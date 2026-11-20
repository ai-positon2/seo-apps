import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { projectsApi, relativeTime } from '../../lib/projectsApi';
import { useActiveProjectId } from '../../lib/activeProject';
import { useUrlState } from '../../lib/useUrlState';
import {
  bandTone, isScored, orderWorstFirst, pathOf, pendingPage, pickSelection, plainFailure, runDidNotFinish,
} from '../../lib/pageReportPicker';
import { HIDE } from '../minimal/hide';

// ── The bar above a module's own report ──────────────────────────────────────
//
// SEO & GEO, On-Page and Agent Readiness each audit ONE page, and a project has
// many. So a project run holds a report per crawled page, and this is how you
// move between them: it loads the selected page's report into the page's own
// report view, and the report itself is untouched below.
//
// What it has to communicate, in one line, without becoming a second report:
//
//   • which client, and that this is a stored run rather than a URL you typed
//   • the site average, and that it IS an average — a single number over ten
//     pages is a different claim from a number about one page
//   • which page you are looking at, how it scored, and how to reach the others
//   • how much of the site was covered, because a 10-page budget over a 50-page
//     crawl is not "the site"
//
// The picker lists pages worst-first, because that is the order somebody fixing
// things wants. The selection defaults to the first page audited — the homepage,
// since pages are audited shallowest-first — because landing on a random deep
// page would be disorienting.

// ── Telling the page which screen to draw ───────────────────────────────────
//
// These three modules render their report from page state, so the page mounted
// showing its "audit a URL" form and this bar swapped it for a report a moment
// later, once the stored run had loaded. Anyone opening a client with a report
// saw the form flash first — the app appearing to forget what it already knew.
//
// So the page no longer guesses. `onResolved(state, info)` reports one of six
// states, and the page draws a skeleton until it is not 'loading':
//
//   'loading'      still finding out whether a stored report exists, or a
//                  different page was picked and its report is on its way —
//                  the page dims or hides the previous page's report
//   'report'       one exists and has been handed over
//   'none'         there is nothing stored; show the input form
//   'page_failed'  the selected page has no report: its audit failed
//   'page_pending' the selected page is still queued or being audited
//   'error'        a stored report exists but could not be read
//
// The last three carry `info` — { url, reason (plain words), detail (the raw
// error), finishedAt, retry; 'page_pending' adds status } — and replace
// whatever report was on screen. The failures
// used to be 'none', which left the previous page's report up under the new
// page's name (Agent Readiness) or showed a blank new-audit form (SEO & GEO).
//
// 'report' is emitted when the report is actually handed to the page, not when
// we merely learn one exists — otherwise the form would be replaced by nothing
// while the per-page fetch was still in flight, trading a flash of form for a
// flash of blank.
export default function ProjectReportBar({ moduleKey, onOpenReport, onResolved }) {
  const [activeProjectId] = useActiveProjectId();

  const [projects, setProjects] = useState(null);
  const [detail, setDetail] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  // The selected page, in the address too (UX-151): a reload or a shared link
  // opens the same page, and Back steps to the page picked before it.
  const [urlPage, setUrlPage] = useUrlState('page', null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState(null);
  const [crawled, setCrawled] = useState(null);
  const [loadingPage, setLoadingPage] = useState(false);
  const [busy, setBusy] = useState(false);
  // An action of this bar failed (re-run, remove a page). Shown in the bar; the
  // report under it is unaffected.
  const [error, setError] = useState(null);
  // The module detail itself could not be read: there may well be a stored
  // report, so this is 'error', never 'none'.
  const [loadError, setLoadError] = useState(null);
  // Bumped by "Try again" to refetch the selected page's report.
  const [retryTick, setRetryTick] = useState(0);

  // Hand a report over once per (run, page): without this it re-fires on every
  // render and fights whatever the reader does inside the report.
  const openedKey = useRef(null);
  const boxRef = useRef(null);

  // Held in a ref for the same reason as onOpenReport below: pages pass an inline
  // arrow, so depending on it would re-run these effects every render.
  const resolvedCb = useRef(onResolved);
  useEffect(() => { resolvedCb.current = onResolved; }, [onResolved]);
  const resolvedState = useRef(null);
  const emitResolved = useCallback((state, info = null, { force = false } = {}) => {
    // 'none' must never overwrite 'report'. A background reload of the detail
    // briefly has no pages, and letting that emit 'none' would drop the reader
    // back onto the input form with their report still on screen underneath.
    // A different page being picked is not a background reload: `force` lets
    // that replace the report on screen.
    if (resolvedState.current === state && !info && !force) return;
    if (!force && state === 'none' && resolvedState.current === 'report') return;
    resolvedState.current = state;
    if (resolvedCb.current) resolvedCb.current(state, info);
  }, []);

  const retryPage = useCallback(() => {
    openedKey.current = null;
    setRetryTick((n) => n + 1);
  }, []);

  const project = useMemo(() => {
    if (!projects?.length) return null;
    return projects.find((p) => p.id === activeProjectId) || projects[0];
  }, [projects, activeProjectId]);

  // ── Which project this bar reads, before the list can say ─────────────────
  //
  // The module detail used to wait for /api/projects, which put this bar two
  // round trips deep before anything appeared: list the projects, THEN read the
  // module — each starting only once the last had landed. The page above shows a
  // skeleton for the whole of it, so on this deployment that was ~950ms of
  // resolving before a stored report could even be drawn.
  //
  // The list almost always just confirms the id already sitting in localStorage,
  // so that id is used immediately and the list merely corrects it. When the two
  // agree — the overwhelmingly common case — the two reads have been in flight
  // together for one round trip instead of two. When they disagree (a deleted
  // project, a different workspace) `project` resolves to something else and the
  // effect below re-runs against it.
  //
  // Speculative, not trusted: the id is membership-checked server-side like any
  // other, so a stale one gets a 403 rather than somebody else's report. This is
  // the same pattern the home dashboard uses for the same reason.
  const readProjectId = project?.id || (projects === null ? activeProjectId : null);

  // Whether the list has come back yet, as a ref rather than a dependency.
  //
  // `load` must NOT re-run just because `projects` resolved. In the common case
  // the list confirms the id the read already used, and depending on `project`
  // would fire an identical second request the moment it landed — turning the
  // saved round trip back into two. `readProjectId` is a string, so when the
  // list agrees it does not change and the effect stays put.
  const listSettled = useRef(false);
  useEffect(() => { if (projects !== null) listSettled.current = true; }, [projects]);

  // The project this bar is currently meant to be showing, readable from inside
  // a read that started before it changed. When the list rejects the speculative
  // id there are two reads in flight — the stale one and the corrected one — and
  // nothing makes them resolve in the order they were sent. Without this the
  // slower of the two wins, which can be the wrong client's report.
  const wantedProjectId = useRef(readProjectId);
  useEffect(() => { wantedProjectId.current = readProjectId; }, [readProjectId]);

  useEffect(() => {
    let cancelled = false;
    projectsApi.list()
      .then((d) => { if (!cancelled) setProjects(d.projects || []); })
      .catch(() => { if (!cancelled) setProjects([]); });
    return () => { cancelled = true; };
  }, []);

  // Read inside load() without making it depend on the address.
  const urlPageRef = useRef(urlPage);
  useEffect(() => { urlPageRef.current = urlPage; }, [urlPage]);

  const load = useCallback(async () => {
    if (!readProjectId) return;
    try {
      const next = await projectsApi.moduleDetail(readProjectId, moduleKey);
      if (wantedProjectId.current !== readProjectId) return;   // see wantedProjectId
      setDetail(next);
      setLoadError(null);
      if ((next.pages || []).length) {
        setSelectedId((current) => pickSelection(next.pages, {
          // The address only on the first pick; after that it follows the bar.
          wanted: current ? null : urlPageRef.current,
          current,
        }));
      }
    } catch (e) {
      // A speculative read the list has not confirmed yet is allowed to fail
      // quietly: `project` is about to resolve and this effect will run again
      // against whatever the server actually returned. Reporting it would flash
      // an error for a client nobody asked to see.
      if (!listSettled.current) return;
      if (wantedProjectId.current !== readProjectId) return;
      setDetail(null);
      setLoadError(e);
    }
  }, [readProjectId, moduleKey]);

  useEffect(() => { load(); }, [load]);

  // Back and Forward change ?page= under the bar: follow it. A page id this run
  // does not have (another client's, a deleted page) is ignored, and no
  // parameter means the first page audited.
  useEffect(() => {
    const list = detail?.pages || [];
    if (!list.length) return;
    const next = pickSelection(list, { wanted: urlPage });
    if (urlPage && next !== urlPage) return;
    setSelectedId((current) => (current === next ? current : next));
  }, [urlPage, detail?.pages]);

  // A pick by the reader: one history entry per page chosen.
  const choosePage = useCallback((id) => {
    if (!id) return;
    setSelectedId(id);
    setUrlPage(id);
  }, [setUrlPage]);

  // Switching client resets what this bar has decided.
  //
  // Two things went stale across a switch and they compounded. `selectedId` was
  // only ever set when empty (`current || first`), so it kept pointing at a page
  // run belonging to the previous client. And the resolved-state guard below
  // refuses to go from 'report' back to 'none' — deliberately, so a background
  // reload cannot flash the input form — which meant a new client with no stored
  // report kept the previous client's report on screen indefinitely.
  //
  // Clearing both on the project id makes the guard mean what it was written to
  // mean: it protects a reload WITHIN one client, not across two.
  //
  // It clears state belonging to ANOTHER client, so it must not fire the first
  // time a client resolves — there is no previous one, and by then the
  // speculative read above has usually already fetched this client's detail.
  // Wiping it there left `detail` null with nothing to refetch it (the read is
  // keyed on the project id, which had not changed), and the resolve effect
  // below returns early without a detail: the page sat on its skeleton forever.
  // A null `previous` means nothing stale exists, so there is nothing to clear.
  const lastProjectId = useRef(null);
  useEffect(() => {
    if (!project) return;
    const previous = lastProjectId.current;
    if (previous === project.id) return;
    lastProjectId.current = project.id;
    if (previous === null) return;
    setSelectedId(null);
    setDetail(null);
    // The previous client's page id means nothing for this one.
    setUrlPage(null, { replace: true });
    openedKey.current = null;
    resolvedState.current = null;
    emitResolved('loading');
  }, [project, emitResolved, setUrlPage]);

  // An audit in flight adds a page every minute or two. Without this the picker
  // shows whatever existed when the page was opened and looks stuck, which is the
  // same lie the dashboard card used to tell.
  //
  // A single page still being audited polls too (one added with "Analyze another
  // page" belongs to a finished run), so its 'page_pending' state gives way to
  // the report once it lands instead of waiting for a reload.
  const selectedPending = Boolean(pendingPage((detail?.pages || []).find((p) => p.pageRunId === selectedId)));
  useEffect(() => {
    if (!detail?.pagesFromInFlightRun && !selectedPending) return undefined;
    const timer = setInterval(() => { load(); }, 15000);
    return () => clearInterval(timer);
  }, [detail?.pagesFromInFlightRun, selectedPending, load]);

  useEffect(() => {
    if (!pickerOpen) return undefined;
    const onDoc = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setPickerOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setPickerOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [pickerOpen]);

  const pages = detail?.pages || [];
  const isPerPage = Boolean(detail?.isPerPage);

  // Resolve the "nothing to show" cases. The positive case is emitted below, at
  // the moment the report is handed over.
  useEffect(() => {
    if (projects === null) return;                 // still loading the client list
    if (!project) { emitResolved('none'); return; }
    if (loadError && !detail) {
      emitResolved('error', {
        url: null,
        reason: plainFailure(loadError.message, { kind: 'fetch', status: loadError.status }),
        detail: loadError.message,
        retry: load,
      }, { force: true });
      return;
    }
    if (!detail) return;                           // still loading this module
    const hasStored = detail.isPerPage
      ? (detail.pages || []).length > 0
      : Boolean(detail.payload?.native);
    if (!hasStored) emitResolved(detail.inFlightRun ? 'loading' : 'none');
  }, [projects, project, detail, loadError, load, emitResolved]);

  const ordered = useMemo(() => orderWorstFirst(pages), [pages]);

  const selected = pages.find((p) => p.pageRunId === selectedId) || null;
  const position = ordered.findIndex((p) => p.pageRunId === selectedId);

  // Every page passes onOpenReport as an inline arrow, so its identity changes on
  // each parent render. Held in a ref rather than depended on: On-Page polls every
  // 3.5s, and a poll landing mid-fetch would otherwise cancel the page load while
  // the guard below stopped it being retried — a report that never arrives.
  const openReport = useRef(onOpenReport);
  useEffect(() => { openReport.current = onOpenReport; }, [onOpenReport]);

  // Load the selected page's report into the page's own report view.
  useEffect(() => {
    if (!openReport.current || !project) return;
    const runId = detail?.pagesRunId || detail?.run?.id;
    if (!runId) return;

    // Site-level module, or a run stored before per-page reports: one report.
    if (!isPerPage || !pages.length) {
      const native = detail?.payload?.native;
      if (!native) return;
      const key = `${runId}:site`;
      if (openedKey.current === key) return;
      openedKey.current = key;
      openReport.current(native, detail);
      emitResolved('report');
      return;
    }

    if (!selectedId) return;
    // A page row exists before its report does. It has its own key, so the
    // once-per-page guard is not consumed until it finishes (or the first
    // homepage report never opens) — but picking it must still take the
    // previous page's report off screen: it used to return here with no state
    // at all, leaving that report undimmed under this page's name.
    const pending = pendingPage(selected);
    if (pending) {
      const pendingKey = `${runId}:${selectedId}:pending`;
      if (openedKey.current === pendingKey) return;
      openedKey.current = pendingKey;
      emitResolved('page_pending', pending, { force: true });
      return;
    }
    const key = `${runId}:${selectedId}`;
    if (openedKey.current === key) return;
    // A different page than the one on screen: until its report lands, the old
    // one must not sit under the new page's name. 'loading' tells the page to
    // dim it; a failure below replaces it outright.
    const switching = Boolean(openedKey.current) && openedKey.current !== key;
    openedKey.current = key;
    if (switching) emitResolved('loading', null, { force: true });
    const failInfo = (reason, raw) => ({
      url: selected?.url || null,
      reason,
      detail: raw || null,
      finishedAt: selected?.finishedAt || null,
      retry: retryPage,
    });

    let cancelled = false;
    // Whether this fetch got far enough to be worth keeping the claim above.
    //
    // `openedKey` is claimed BEFORE the request, to stop the report being
    // re-fetched on every render. But the claim outlived a cancellation: if any
    // dependency changed while the request was in flight, the cleanup below set
    // `cancelled` — so the reply was dropped — and the re-run then found the key
    // already claimed and returned without fetching anything. Nothing handed a
    // report over, nothing called emitResolved, and the page sat on its skeleton
    // for ever. The note above openReport describes this exact trap and only
    // closed one door into it; every other dependency in the array below is
    // another, and `detail` walks through it whenever a second read of the module
    // lands (React's development double-invoke does that on every mount).
    //
    // So a cancelled-in-flight request gives the key back and the next run
    // retries. A settled one keeps it, which is what stops the re-fetch loop.
    let settled = false;
    setLoadingPage(true);
    projectsApi.modulePageReport(project.id, selectedId)
      .then(({ page }) => {
        settled = true;
        if (cancelled) return;
        if (page.native) {
          openReport.current(page.native, detail, page);
          emitResolved('report', null, { force: true });
        } else {
          // The page's audit failed (or stored nothing): say so in its place.
          emitResolved('page_failed', {
            ...failInfo(plainFailure(page.error), page.error),
            finishedAt: page.finishedAt || selected?.finishedAt || null,
          }, { force: true });
        }
      })
      .catch((e) => {
        settled = true;
        if (cancelled) return;
        emitResolved('error', failInfo(plainFailure(e.message, { kind: 'fetch', status: e.status }), e.message), { force: true });
      })
      .finally(() => { if (!cancelled) setLoadingPage(false); });

    return () => {
      cancelled = true;
      if (!settled && openedKey.current === key) openedKey.current = null;
    };
  // `retryTick` re-runs this after "Try again" has released the key.
  }, [project, detail, isPerPage, pages.length, selectedId, selected?.status, emitResolved, retryTick, retryPage]);

  // ── Analyze another page ──────────────────────────────────────────────────
  //
  // The default report is five pages: the homepage and four chosen to cover
  // different page types. That is a sample, and the page somebody actually cares
  // about is often not in it. This adds one, audits it the same way, and the
  // run's average is recomputed server-side from all its pages — so the number at
  // the top always equals the mean of the list underneath it.
  //
  // The crawl inventory is fetched only when the panel is opened. It is a whole
  // page list, and most visits to a report never open this.
  async function openAdd() {
    setAddOpen((open) => !open);
    setAddError(null);
    if (crawled || !project) return;
    try {
      const data = await projectsApi.projectPages(project.id);
      setCrawled(data.pages || []);
    } catch {
      // Not fatal: the manual field still works, and that is the fallback the
      // panel offers when there is no inventory to list.
      setCrawled([]);
    }
  }

  async function addPage(url) {
    if (!project || !url) return;
    setAdding(true);
    setAddError(null);
    try {
      const result = await projectsApi.addModulePage(project.id, moduleKey, url);
      const next = await projectsApi.moduleDetail(project.id, moduleKey);
      setDetail(next);
      setAddOpen(false);
      // Jump to what was just added, which is what the click was asking for.
      const added = (next.pages || []).find((p) => p.pageRunId === result.page?.id)
        || (next.pages || []).find((p) => p.url === url);
      if (added) choosePage(added.pageRunId);
    } catch (e) {
      setAddError(e);
    } finally {
      setAdding(false);
    }
  }

  // Take a page somebody added back out (UX-217). The server refuses pages the
  // audit chose itself, and recomputes the average from what is left.
  async function removePage(page) {
    if (!project || !page) return;
    const ok = window.confirm(
      `Remove ${pathOf(page.url)} from this report? Its score leaves the site average. `
      + 'You can add it again later, which audits it again.',
    );
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await projectsApi.removeModulePage(project.id, moduleKey, page.pageRunId);
      const next = await projectsApi.moduleDetail(project.id, moduleKey);
      setPickerOpen(false);
      if (page.pageRunId === selectedId) {
        openedKey.current = null;
        setSelectedId(null);
        setUrlPage(null, { replace: true });
        emitResolved('loading', null, { force: true });
      }
      setDetail(next);
      if (page.pageRunId === selectedId) setSelectedId(pickSelection(next.pages));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  async function rerun() {
    if (!project) return;
    setBusy(true);
    setError(null);
    try {
      await projectsApi.runModule(project.id, moduleKey);
      openedKey.current = null;
      setSelectedId(null);
      // The new run's pages have new ids; the old one in the address is stale.
      setUrlPage(null, { replace: true });
      await load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  if (!project || !detail) return null;

  const { card, run, payload } = detail;
  const homepageOnly = (detail.pagesFromInFlightRun ? detail.inFlightRun?.trigger === 'project_setup'
    : payload?.scope === 'homepage') && pages.length <= 1;
  const label = detail.module?.label || moduleKey;
  const scored = Boolean(card?.scored);

  // A per-page module can still hold a run stored before per-page reports — one
  // report, for one url. Its score is that page's score, so calling it a site
  // average would be a straightforwardly false label. Everything below keys off
  // whether this run actually covered pages, not off what the module usually does.
  const perPageRun = isPerPage && pages.length > 0;

  // Nothing stored yet: one line, and the way to get a report.
  if ((!run && !pages.length) || (!pages.length && !payload?.native)) {
    const pending = detail.inFlightRun;
    // A run that failed is not a client that never ran (UX-182): it has a date
    // and a reason, and the next step is to try again, not to "run it now".
    const unfinished = !pending && runDidNotFinish(run);
    const when = run?.finishedAt || run?.startedAt;
    return (
      <Bar>
        <Group>
          <Eyebrow>{project.name}</Eyebrow>
          <Text>
            {pending ? <><strong>{label}</strong> · {pending.status === 'queued' ? 'queued' : 'auditing now'}
              {pending.trigger === 'project_setup' ? ' · homepage audit starts automatically' : ''}</>
              : unfinished
                ? <>Last <strong>{label}</strong> run{when ? ` ${relativeTime(when)}` : ''} didn’t finish
                  {run.status === 'cancelled' ? ' — it was stopped' : ''}</>
                : <>No stored <strong>{label}</strong> report yet
                  {payload?.reason === 'no_completed_crawl' ? ' — these audits run across the pages a crawl finds' : ''}</>}
          </Text>
          {unfinished && run.status === 'failed' && (
            <span title={run.error || undefined} style={{ fontSize: 11.5, color: 'var(--text-3)', whiteSpace: 'normal' }}>
              {plainFailure(run.error || run.note)}
            </span>
          )}
        </Group>
        <Spacer />
        {!pending && detail.module?.runnable && (
          <Action onClick={rerun} busy={busy}>
            {busy ? 'Running…' : unfinished ? 'Try again' : 'Run it now'}
          </Action>
        )}
        {error && <ErrorText>{error.message}</ErrorText>}
      </Bar>
    );
  }

  return (
    <Bar>
      <Group>
        <Eyebrow>{project.name}</Eyebrow>
        <Text>
          {detail.pagesFromInFlightRun
            ? `${label} · auditing now`
            : `${label} · stored run ${run?.finishedAt ? relativeTime(run.finishedAt) : ''}`}
        </Text>
      </Group>

      {/* A page list that is still growing must say so, or a reader takes the
          pages shown for the whole audit. */}
      {detail.pagesFromInFlightRun && (
        <Group>
          <Eyebrow>In progress</Eyebrow>
          <Text>
            {pages.filter((p) => !['queued', 'running'].includes(p.status)).length} page{pages.length === 1 ? '' : 's'} done
            {' '}<Dim>{homepageOnly ? 'auditing the homepage' : 'more appear as the crawl finds them'}</Dim>
          </Text>
        </Group>
      )}

      {/* The site figure, labelled as an average so it is not read as one page's
          score. */}
      {perPageRun && (
        <Group>
          <Eyebrow>{homepageOnly ? 'Homepage score' : 'Site average'}</Eyebrow>
          <Text>
            {/* A homepage-only run whose one page failed has no score of its own
                to show here, whatever the run row says (UX-181). */}
            {homepageOnly && selected?.status === 'failed'
              ? <em>Not scored — couldn’t be checked</em>
              : scored ? <strong>{card.score}/100</strong> : <em>not scored</em>}
            {/* SEO & GEO: the same two averages the dashboard card shows, from the
                same server function, so the card and this bar always agree. */}
            {detail.sideScores && (
              <>
                {/* Neutral, like the site average beside them: this bar applies no
                    score bands of its own (moduleDetail.test.js). */}
                {' · '}SEO <strong>{detail.sideScores.seo ?? '—'}</strong>
                {' · '}GEO <strong>{detail.sideScores.geo ?? '—'}</strong>
              </>
            )}
            {' '}
            <Dim>
              {homepageOnly ? 'homepage only' : scored
                ? `mean of ${payload?.pagesScored ?? pages.length} page${(payload?.pagesScored ?? pages.length) === 1 ? '' : 's'}`
                : 'this module reports findings'}
            </Dim>
          </Text>
        </Group>
      )}

      {/* Coverage, because a page budget over a bigger crawl is not "the site" —
          and which pages were picked matters as much as how many. */}
      {perPageRun && payload && (
        <span {...HIDE} style={{ display: 'contents' }}>
        <Group>
          <Eyebrow>Coverage</Eyebrow>
          <Text title={payload.pageSelection ? `Pages chosen: ${payload.pageSelection}` : undefined}>
            {homepageOnly ? 'Homepage only' : coverageText(payload)}
            {payload.pagesSkipped
              ? (
                <Dim>
                  {' · '}
                  {payload.linkGraph ? 'most linked' : 'shallowest'}
                  {' · '}
                  {payload.pagesSkipped} unaudited
                </Dim>
              )
              : null}
            {payload.pagesFailed ? <Dim>{' · '}{payload.pagesFailed} failed</Dim> : null}
          </Text>
        </Group>
        </span>
      )}

      <Spacer />

      {/* The page walker. */}
      {perPageRun && (
        <div ref={boxRef} style={{ display: 'flex', alignItems: 'center', gap: 6, position: 'relative' }}>
          <Step
            label="Previous page"
            disabled={position <= 0 || loadingPage}
            onClick={() => choosePage(ordered[position - 1]?.pageRunId)}
          >
            ‹
          </Step>

          <button
            type="button"
            onClick={() => setPickerOpen((v) => !v)}
            style={{
              display: 'flex', alignItems: 'center', gap: 8, maxWidth: 380,
              height: 30, padding: '0 10px', cursor: 'pointer',
              background: 'var(--card)', color: 'var(--text)',
              border: `1px solid ${pickerOpen ? 'var(--primary)' : 'var(--border)'}`,
              borderRadius: 'var(--r-sm)', fontFamily: 'var(--font-sans)', fontSize: 12.5,
            }}
          >
            {/* No score on the closed button: beside the site average it read as a
                second, conflicting score for the run. Each page's own score is in
                the list this opens, where it is plainly one page's. */}
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {pathOf(selected?.url) || 'Select a page'}
            </span>
            <Dim>{position >= 0 ? `${position + 1}/${ordered.length}` : `${ordered.length} pages`}</Dim>
            <span style={{ color: 'var(--text-3)' }}>▾</span>
          </button>

          <Step
            label="Next page"
            disabled={position < 0 || position >= ordered.length - 1 || loadingPage}
            onClick={() => choosePage(ordered[position + 1]?.pageRunId)}
          >
            ›
          </Step>

          {pickerOpen && (
            <PagePicker
              pages={ordered}
              selectedId={selectedId}
              onPick={(id) => { choosePage(id); setPickerOpen(false); }}
              onRemove={busy || detail.inFlightRun ? null : removePage}
            />
          )}
        </div>
      )}

      {loadingPage && <Dim>loading…</Dim>}

      {isPerPage && !detail.inFlightRun && (
        <div {...HIDE} style={{ position: 'relative' }}>
          <Action onClick={openAdd} busy={adding}>
            {adding ? 'Analyzing…' : 'Analyze another page'}
          </Action>
          {addOpen && (
            <AddPagePanel
              crawled={crawled}
              already={new Set(pages.map((p) => p.url))}
              busy={adding}
              error={addError}
              pageCount={pages.length}
              onSubmit={addPage}
              onClose={() => setAddOpen(false)}
            />
          )}
        </div>
      )}

      {!detail.inFlightRun && <span {...HIDE} style={{ display: 'contents' }}><Action onClick={rerun} busy={busy}>{busy ? 'Re-running…' : 'Re-run'}</Action></span>}
      <Link to="/" style={linkStyle}>Dashboard</Link>
      {error && <ErrorText>{error.message}</ErrorText>}
    </Bar>
  );
}


/**
 * Pick a crawled URL, or type one.
 *
 * Two ways in because there are two situations: the page is one the crawl found
 * (the common case, and picking it avoids a typo), or it is not — a page added
 * since the crawl, or one the crawl's URL cap never reached.
 *
 * Pages already in the report are listed but disabled rather than hidden. Their
 * absence would read as "the crawl missed it", and the honest answer is "it is
 * already here".
 */
//
// Picking is not auditing (UX-217). One click on a row used to start the audit
// at once — an AI audit that permanently moves the client's site average — with
// no confirm and no undo. A click now only selects; the audit starts from the
// "Audit this page" button, which says what it costs and what it changes, and a
// page added this way can be removed again from the page list.
function AddPagePanel({ crawled, already, busy, error, onSubmit, onClose, pageCount = 0 }) {
  const [query, setQuery] = useState('');
  const [manual, setManual] = useState('');
  const [selectedUrl, setSelectedUrl] = useState(null);

  const list = crawled === null ? null : crawled.filter((p) => {
    if (!query.trim()) return true;
    return String(p.url).toLowerCase().includes(query.trim().toLowerCase());
  });

  return (
    <div
      style={{
        position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 30,
        width: 420, maxWidth: '90vw', padding: 12, borderRadius: 'var(--r-md)',
        background: 'var(--card)', border: '1px solid var(--border)',
        boxShadow: '0 8px 28px rgba(0,0,0,0.28)',
        display: 'flex', flexDirection: 'column', gap: 8,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: '.06em', color: 'var(--text-3)' }}>
          ADD A PAGE TO THIS REPORT
        </span>
        <button
          type="button"
          onClick={onClose}
          style={{ background: 'none', border: 'none', color: 'var(--text-3)', cursor: 'pointer', fontSize: 15, lineHeight: 1 }}
        >
          ×
        </button>
      </div>

      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search pages the crawl found…"
        style={inputStyle}
      />

      <div style={{ maxHeight: 260, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
        {list === null && <Dim>reading the crawl…</Dim>}
        {list !== null && list.length === 0 && (
          <Dim>{crawled.length ? 'Nothing matches that.' : 'No crawled pages on file yet.'}</Dim>
        )}
        {(list || []).slice(0, 200).map((p) => {
          const done = already.has(p.url);
          const picked = selectedUrl === p.url;
          return (
            <button
              key={p.id || p.url}
              type="button"
              role="option"
              aria-selected={picked}
              disabled={done || busy}
              onClick={() => setSelectedUrl(p.url)}
              title={done ? `Already in this report — ${p.url}` : p.url}
              style={{
                display: 'block', width: '100%', boxSizing: 'border-box',
                // flexShrink: 0 is the actual fix — this button is a child of
                // a flex-column list, and a flex item's default min-height is
                // its own "auto", which browsers can still resolve smaller
                // than its content demands once the column is capped and
                // scrolling; the practical effect was every row squeezed down
                // to a few px tall, showing only the top sliver of each line
                // of text (dots and ascenders) rather than full glyphs.
                // flexShrink: 0 + an explicit minHeight/lineHeight makes each
                // row's height non-negotiable, so the scrollbar handles
                // overflow instead of the rows themselves.
                flexShrink: 0, minHeight: 34, lineHeight: '20px',
                textAlign: 'left', padding: '7px 8px', borderRadius: 6, border: 'none',
                background: picked ? 'var(--nav-active-bg)' : 'none',
                boxShadow: picked ? 'inset 2px 0 0 var(--primary)' : 'none',
                cursor: done ? 'default' : 'pointer',
                // Full-strength text color at a readable size — this list is
                // read and picked from, not a caption, so it needs the same
                // contrast as ordinary body text rather than a muted tone.
                color: 'var(--text)', fontFamily: 'var(--font-sans)', fontSize: 13,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                opacity: done ? 0.55 : 1,
              }}
            >
              {/* Not the full URL: every page on a site shares the same
                  protocol and domain, so on a deeply-nested site (location
                  pages, etc.) every row was dominated by that identical
                  prefix, with the one part that actually distinguishes rows —
                  the tail of the path — pushed past the ellipsis cutoff. Same
                  pathOf() the page picker just below already uses. */}
              {pathOf(p.url) || p.url}{done ? '  · in report' : ''}
            </button>
          );
        })}
      </div>

      <div style={{ height: 1, background: 'var(--border)' }} />

      <form
        onSubmit={(e) => { e.preventDefault(); if (manual.trim()) setSelectedUrl(manual.trim()); }}
        style={{ display: 'flex', gap: 6 }}
      >
        <input
          value={manual}
          onChange={(e) => setManual(e.target.value)}
          placeholder="…or paste a URL"
          style={{ ...inputStyle, flex: 1 }}
        />
        <button
          type="submit"
          disabled={busy || !manual.trim()}
          style={{
            fontSize: 12, fontWeight: 600, padding: '6px 10px', borderRadius: 6,
            border: '1px solid var(--border)', background: 'var(--surface)',
            color: 'var(--text-2)', cursor: busy || !manual.trim() ? 'default' : 'pointer',
            opacity: busy || !manual.trim() ? 0.5 : 1,
          }}
        >
          Select
        </button>
      </form>

      {/* The confirm: the only control here that starts an audit. */}
      {selectedUrl ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8, borderRadius: 6, background: 'var(--surface)', border: '1px solid var(--border)' }}>
          <span style={{ fontSize: 12.5, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={selectedUrl}>
            {pathOf(selectedUrl) || selectedUrl}
          </span>
          <Dim>
            Runs an AI audit of this page and adds its score to the site average
            (now {pageCount} page{pageCount === 1 ? '' : 's'}). You can remove it again from the page list.
          </Dim>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={() => setSelectedUrl(null)}
              disabled={busy}
              style={{ fontSize: 12, padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-2)', cursor: 'pointer' }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => onSubmit(selectedUrl)}
              disabled={busy}
              style={{
                fontSize: 12, fontWeight: 600, padding: '6px 12px', borderRadius: 6, border: 'none',
                background: 'var(--primary)', color: 'var(--text-on-primary, #fff)',
                cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1,
              }}
            >
              {busy ? 'Auditing…' : 'Audit this page'}
            </button>
          </div>
        </div>
      ) : (
        <Dim>Pick a page, then confirm. Nothing is audited until you do.</Dim>
      )}

      {error && <ErrorText>{error.message}</ErrorText>}
    </div>
  );
}

const inputStyle = {
  width: '100%', padding: '6px 8px', borderRadius: 6, fontSize: 12,
  border: '1px solid var(--border)', background: 'var(--surface)',
  color: 'var(--text)', boxSizing: 'border-box',
};

// A page somebody added by hand ("Analyze another page") carries a Remove
// action; pages the audit chose itself do not — the server refuses those.
function PagePicker({ pages, selectedId, onPick, onRemove = null }) {
  const [query, setQuery] = useState('');
  const shown = query.trim()
    ? pages.filter((p) => p.url.toLowerCase().includes(query.trim().toLowerCase()))
    : pages;

  return (
    <div
      role="menu"
      style={{
        position: 'absolute', top: 36, right: 0, zIndex: 50,
        width: 420, maxHeight: 420, overflowY: 'auto',
        background: 'var(--card)', border: '1px solid var(--border)',
        borderRadius: 'var(--r-md)', boxShadow: 'var(--shadow-md)', padding: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, padding: '2px 4px 8px' }}>
        <span style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--text-3)' }}>
          Pages · worst first
        </span>
        <span style={{ fontSize: 11, color: 'var(--text-3)' }}>{pages.length} audited</span>
      </div>

      {pages.length > 8 && (
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by URL…"
          style={{
            width: '100%', boxSizing: 'border-box', minHeight: 30, marginBottom: 6,
            padding: '5px 9px', fontSize: 12.5, fontFamily: 'var(--font-sans)',
            color: 'var(--text)', background: 'var(--surface)',
            border: '1px solid var(--border)', borderRadius: 'var(--r-sm)', outline: 'none',
          }}
        />
      )}

      {!shown.length && (
        <div style={{ padding: 10, fontSize: 12.5, color: 'var(--text-3)' }}>
          No audited page matches “{query.trim()}”.
        </div>
      )}

      {shown.map((page) => {
        const active = page.pageRunId === selectedId;
        const counts = page.counts || {};
        const removable = onRemove && page.source === 'user';
        return (
          <div key={page.pageRunId} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            role="menuitem"
            type="button"
            onClick={() => onPick(page.pageRunId)}
            style={{
              flex: 1, minWidth: 0,
              width: '100%', textAlign: 'left', display: 'flex', alignItems: 'center', gap: 10,
              padding: '7px 8px', border: 'none', cursor: 'pointer',
              background: active ? 'var(--nav-active-bg)' : 'transparent',
              borderRadius: 'var(--r-sm)', fontFamily: 'var(--font-sans)', color: 'var(--text)',
            }}
          >
            <ScoreChip score={page.score} status={page.status} band={page.band} />
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
              <span style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {pathOf(page.url)}
              </span>
              <span style={{ fontSize: 11, color: 'var(--text-3)' }}>
                {page.status === 'failed'
                  ? (page.error ? `failed — ${page.error}` : 'failed')
                  : [
                    // The module's own band first: it says what the number means.
                    isScored(page) ? page.band : null,
                    counts.error ? `${counts.error} error` : null,
                    counts.warning ? `${counts.warning} warning` : null,
                    counts.notice ? `${counts.notice} notice` : null,
                  // An unread page (refused, error page) says why it has no score.
                  ].filter(Boolean).join(' · ') || page.error || page.band || 'no findings'}
              </span>
            </span>
          </button>
          {removable && (
            <button
              type="button"
              onClick={() => onRemove(page)}
              title="Remove this page you added from the report and the site average"
              style={{
                flexShrink: 0, fontSize: 11.5, padding: '4px 8px', borderRadius: 'var(--r-sm)',
                border: '1px solid var(--border)', background: 'transparent',
                color: 'var(--text-2)', cursor: 'pointer',
              }}
            >
              Remove
            </button>
          )}
          </div>
        );
      })}
    </div>
  );
}

// The dashboard's own three tones, so a page chip and a module card agree about
// what good and bad look like.
const TONE_COLOR = { pos: 'var(--primary)', warn: 'var(--viz-warn)', neg: 'var(--viz-neg)' };

/**
 * A page's score, or what it is instead.
 *
 * An em dash where the module has no rubric, an exclamation where the page could
 * not be audited. Never a 0 standing in for either.
 */
function ScoreChip({ score, status, band }) {
  const failed = status === 'failed';
  const has = isScored({ score });
  const tone = failed
    ? TONE_COLOR.neg
    : (has && TONE_COLOR[bandTone(band, score)]) || 'var(--text-3)';

  return (
    <span
      title={failed ? 'This page could not be audited'
        : has ? `Score ${score}${band ? ` — ${band}` : ''}`
          : 'This module reports findings, not a score'}
      style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        minWidth: 30, height: 20, padding: '0 6px', flexShrink: 0,
        borderRadius: 'var(--r-pill)', fontSize: 11, fontWeight: 600,
        fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums',
        color: tone, background: `color-mix(in srgb, ${tone} 14%, transparent)`,
      }}
    >
      {failed ? '!' : has ? Math.round(score) : '—'}
    </span>
  );
}

// ── Bar chrome ──────────────────────────────────────────────────────────────

const linkStyle = {
  color: 'var(--primary-text)', fontSize: 12.5, textDecoration: 'none', whiteSpace: 'nowrap',
};

// Single-page runs record pagesAudited but no pagesCrawled, which printed
// "1 of undefined crawled". Say only what the payload actually knows.
function coverageText(payload) {
  const audited = Number(payload.pagesAudited);
  const crawled = Number(payload.pagesCrawled);
  if (Number.isFinite(audited) && Number.isFinite(crawled) && crawled > 0) {
    return `${audited.toLocaleString()} of ${crawled.toLocaleString()} crawled pages`;
  }
  if (Number.isFinite(audited)) return `${audited.toLocaleString()} page${audited === 1 ? '' : 's'} audited`;
  return 'Coverage not recorded';
}

function Bar({ children }) {
  return (
    <div
      style={{
        display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap',
        padding: '10px 14px', marginBottom: 16,
        borderRadius: 'var(--r-md)',
        background: 'var(--surface)', border: '1px solid var(--border)',
        fontSize: 12.5, color: 'var(--text-2)',
      }}
    >
      {children}
    </div>
  );
}

const Group = ({ children }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>{children}</div>
);

const Eyebrow = ({ children }) => (
  <span style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.09em', color: 'var(--text-3)' }}>
    {children}
  </span>
);

const Text = ({ children }) => (
  <span style={{ fontSize: 12.5, color: 'var(--text)', whiteSpace: 'nowrap' }}>{children}</span>
);

const Dim = ({ children }) => (
  <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>{children}</span>
);

const ErrorText = ({ children }) => (
  <span style={{ fontSize: 12, color: 'var(--danger)' }}>{children}</span>
);

const Spacer = () => <span style={{ flex: 1 }} />;

function Step({ children, label, disabled, onClick }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      style={{
        width: 26, height: 30, display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'var(--card)', color: disabled ? 'var(--text-3)' : 'var(--text)',
        border: '1px solid var(--border)', borderRadius: 'var(--r-sm)',
        cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1,
        fontSize: 15, lineHeight: 1, padding: 0,
      }}
    >
      {children}
    </button>
  );
}

function Action({ onClick, busy, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      style={{
        ...linkStyle,
        background: 'none', border: 'none', padding: 0,
        cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1,
      }}
    >
      {children}
    </button>
  );
}
