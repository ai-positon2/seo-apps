import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { SectionHeader } from '../ui/SectionHeader';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Badge } from '../ui/Badge';
import { EmptyState } from '../ui/EmptyState';
import { DataTable } from '../ui/DataTable';
import { ProgressSteps } from '../ui/ProgressSteps';
import { useToast } from '../ui/Toast';
import ModuleRuns from '../components/ModuleRuns';
import HubSpokeReport, { healthVariant } from '../components/contentArchitect/HubSpokeReport';
import { InfoTip } from '../components/seoGeo/report/reportKit';
import { ca } from '../lib/contentArchitectApi';
import { friendlyError } from '../components/contentArchitect/friendlyError';
import { useActiveProjectId } from '../lib/activeProject';
import { useActiveProject } from '../lib/useActiveProject';
import { projectsApi } from '../lib/projectsApi';
import { matchClientSlug, KB_CLIENT_SLUGS } from '../lib/clientMatch';
import { HIDE } from '../components/minimal/hide';
import { withClusterArchived, withTopicRestored, archivedScoreNote } from '../lib/archivedTopics';
import { isCurrentHubMethod, EARLIER_HUB_METHOD_TEXT } from '../components/home/cardEvidence';

const DISCOVER_STEPS = [
  { id: 'sitemap', label: 'Find sitemap' },
  { id: 'crawl-fallback', label: 'Crawl fallback' },
  { id: 'patterns', label: 'Group patterns' },
  { id: 'classify', label: 'Classify page types' },
];

const ANALYZE_STEPS = [
  { id: 'crawl', label: 'Read pages' },
  { id: 'linkgraph', label: 'Map internal links' },
  { id: 'cluster', label: 'Group into topics' },
  { id: 'naming', label: 'Name clusters' },
  { id: 'hubs', label: 'Select hub pages' },
  { id: 'diagnostics', label: 'Run diagnostics' },
  { id: 'relevance', label: 'Assess freshness' },
];

const CLASSIFICATION_META = {
  article: { label: 'Article', variant: 'success' },
  service: { label: 'Service', variant: 'info' },
  location: { label: 'Location', variant: 'info' },
  exclude: { label: 'Exclude', variant: 'danger' },
  static: { label: 'Static', variant: 'neutral' },
  // Staff, team, provider and leadership pages. Its own category rather than
  // folding into Article, which is what a bare {slug} pattern with no other
  // signal used to default to — see PEOPLE_TERMS in patternClassifier.js.
  people: { label: 'People', variant: 'neutral' },
  // Genuinely unclassifiable: neither the keyword rules nor the AI pass could
  // place the pattern. Site-specific page types don't get their own category —
  // that list would never stop growing — so they land here, unchecked by
  // default, for the user to glance at rather than being auto-included.
  unknown: { label: 'Other', variant: 'warning' },
};

const VERTICAL_OPTIONS = ['dental', 'healthcare', 'legal', 'saas', 'ecommerce', 'home-services', 'other'];

export default function ContentArchitectProjectPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const [activeProjectId, setActiveProjectId] = useActiveProjectId();

  const [project, setProject] = useState(null);
  const [screen, setScreen] = useState('loading'); // loading | discovering | patterns | analyzing | results
  const [steps, setSteps] = useState({});
  const [error, setError] = useState(null);
  const [patterns, setPatterns] = useState([]);
  const [vertical, setVertical] = useState(null);
  const [discoverMeta, setDiscoverMeta] = useState(null);
  const [saving, setSaving] = useState(false);
  const [analyzeSteps, setAnalyzeSteps] = useState({});
  const [analysis, setAnalysis] = useState(null);
  // Which pages/topics in the current analysis already have a completed
  // Enhance/Recommend run — refetched whenever the analysis changes (a new
  // suggested topic needs checking too), never blocking the report itself.
  const [actionStatus, setActionStatus] = useState({ enhancedUrls: {}, recommendedTopics: {} });
  const [exportingFormat, setExportingFormat] = useState(null);
  const [competitorsText, setCompetitorsText] = useState('');
  const [savingCompetitors, setSavingCompetitors] = useState(false);
  const esRef = useRef(null);
  const startedRef = useRef(false);

  useEffect(() => () => esRef.current?.close(), []);

  useEffect(() => {
    if (!analysis) return;
    let cancelled = false;
    ca.getActionStatus(id).then((status) => { if (!cancelled) setActionStatus(status); }).catch(() => {});
    return () => { cancelled = true; };
  }, [analysis, id]);

  // Everything made from this report — keyword sets, article drafts, page
  // enhancements — shown beside the hub, spoke or topic it belongs to.
  // Reloaded on return to the page (the tools that make it are other pages)
  // and whenever a panel here saves something.
  const [work, setWork] = useState(null);
  const loadWork = useCallback(() => {
    ca.getWork(id).then(setWork).catch(() => {});
  }, [id]);
  useEffect(() => { if (analysis) loadWork(); }, [Boolean(analysis), loadWork]); // eslint-disable-line react-hooks/exhaustive-deps

  // Set once here, reused automatically by every "Suggest spokes" click after
  // this — not re-asked per suggestion request.
  // One competitor list per client (docs/design-audit/02-plan-one-client.md):
  // an analysis with none of its own starts from its project's competitors,
  // instead of asking for domains the project already holds.
  const { project: platformProject } = useActiveProject();
  const projectCompetitors = (platformProject?.id && platformProject.id === project?.platformProjectId
    ? (platformProject.competitors || []) : [])
    .map((c) => (typeof c === 'string' ? c : c?.host || c?.domain || c?.normalized_origin || ''))
    .map((c) => String(c).replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, ''))
    .filter(Boolean);
  const competitorsFromProject = !(project?.competitors || []).length && projectCompetitors.length > 0;
  // The knowledge-base client for inline keyword research and the Content
  // Writer handoff: the linked project's brand first (its name, e.g.
  // "Riccobene", rather than its host, brushandfloss.com), then the host.
  const linkedProject = platformProject?.id && platformProject.id === project?.platformProjectId ? platformProject : null;
  const kbClient = matchClientSlug(linkedProject, KB_CLIENT_SLUGS)
    || matchClientSlug({ name: project?.name, primaryDomain: { host: project?.domain || project?.name } }, KB_CLIENT_SLUGS)
    || '';
  useEffect(() => {
    const own = project?.competitors || [];
    setCompetitorsText((own.length ? own : projectCompetitors).join(', '));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id, projectCompetitors.join(',')]);

  async function saveCompetitors() {
    setSavingCompetitors(true);
    try {
      const competitors = competitorsText.split(',').map((s) => s.trim()).filter(Boolean);
      const updated = await ca.setCompetitors(id, competitors);
      setProject(updated);
      toast.add({ title: 'Competitors saved', description: 'Used automatically by "Suggest new spokes".' });
    } catch (e) {
      toast.add({ title: 'Save failed', description: friendlyError(e), variant: 'danger' });
    } finally {
      setSavingCompetitors(false);
    }
  }

  // A report link opens that client's report (UX-082). On first load the
  // report's client becomes the active one, whatever the reader last picked;
  // only a client switch made afterwards leaves for that client's landing.
  // Redirecting on any mismatch threw away every link to a client other than
  // the selected one.
  const adoptedRef = useRef(null);
  useEffect(() => {
    const owner = project?.platformProjectId;
    if (!owner) return;
    if (adoptedRef.current !== owner) {
      adoptedRef.current = owner;
      if (activeProjectId !== owner) setActiveProjectId(owner);
      return;
    }
    if (activeProjectId && activeProjectId !== owner) navigate('/content-architect');
  }, [activeProjectId, project?.platformProjectId, navigate, setActiveProjectId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const proj = await ca.getProject(id);
        if (cancelled) return;
        setProject(proj);
        if (proj.platformProjectId) {
          // Adopting the report's client is the effect above's job.
          const existingAnalysis = await ca.getFullAnalysis(id).catch(() => null);
          if (cancelled) return;
          if (existingAnalysis) {
            setAnalysis(existingAnalysis);
            setScreen('results');
          } else {
            // Said on arrival, so landing on "Not started" reads as an answer
            // rather than a silent redirect (UX-145).
            navigate('/content-architect', { replace: true, state: { missingAnalysis: true } });
          }
          return;
        }
        if (proj.workflowState === 'created') {
          if (!startedRef.current) { startedRef.current = true; startDiscovery(); }
        } else {
          setVertical(proj.vertical);
          const existing = await ca.getPatterns(id).catch(() => null);
          setPatterns(existing || []);
          const existingAnalysis = await ca.getFullAnalysis(id).catch(() => null);
          if (existingAnalysis) {
            setAnalysis(existingAnalysis);
            setScreen('results');
          } else {
            // Discovery finished (or was interrupted) without ever reaching a
            // saved analysis — most likely the tab closed mid auto-run. Land
            // in the pattern editor so "Confirm Patterns" can kick the
            // pipeline off again, rather than showing nothing.
            setScreen('patterns');
          }
        }
      } catch (e) {
        if (cancelled) return;
        // No such analysis — or one this user may not see, which the server
        // answers identically. Every way here is a link: the dashboard card, the
        // module panel, a bookmark. Before 0032 some of those ids named a file on
        // another machine that no longer has it, so the link outlived its
        // report. The tool page reconnects the active project and says what to
        // do next; an error with a Retry that retries the same missing id does not.
        if (e.status === 404) {
          navigate('/content-architect', { replace: true, state: { missingAnalysis: true } });
          return;
        }
        setError(e.message);
      }
    })();
    return () => { cancelled = true; esRef.current?.close(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  async function refreshProjectAnalysis() {
    try {
      await projectsApi.connectContentArchitect(project.platformProjectId, { retry: true });
      navigate('/content-architect');
    } catch (e) {
      toast.add({ title: 'Could not start analysis', description: friendlyError(e), variant: 'danger' });
    }
  }

  async function startDiscovery() {
    setScreen('discovering');
    setError(null);
    setSteps({});
    try {
      const { token } = await ca.discoverInit(id);
      const es = new EventSource(ca.discoverStreamUrl(id, token));
      esRef.current = es;
      es.addEventListener('step', (e) => {
        const d = JSON.parse(e.data);
        setSteps((prev) => ({ ...prev, [d.id]: { status: d.status, message: d.message } }));
      });
      es.addEventListener('ready', (e) => {
        const d = JSON.parse(e.data);
        setPatterns(d.patterns);
        setVertical(d.vertical);
        setDiscoverMeta(d);
        // No manual confirmation gate — discovery flows straight into
        // analysis using the classifier's own pattern selection. Anyone who
        // wants to change what's included can still do so from the results
        // screen's "Edit Pattern Selection".
        runAnalysisFor(d.patterns, d.vertical);
      });
      es.addEventListener('fail', (e) => {
        const d = JSON.parse(e.data);
        setError(d.message);
      });
      es.addEventListener('done', () => es.close());
      es.onerror = () => es.close();
    } catch (e) {
      setError(e.message);
    }
  }

  function toggleIncluded(pattern) {
    setPatterns((prev) => prev.map((p) => (p.pattern === pattern ? { ...p, included: !p.included } : p)));
  }

  // Saves the given pattern selection, then runs full analysis directly — no
  // intermediate draft-clustering preview to click through. Used both right
  // after discovery (automatically) and from the pattern editor's "Confirm
  // Patterns" button (manually, after an edit).
  async function runAnalysisFor(patternsArg, verticalArg) {
    setSaving(true);
    try {
      await ca.savePatterns(id, patternsArg.map((p) => ({ pattern: p.pattern, included: p.included })), verticalArg);
    } catch (e) {
      toast.add({ title: 'Save failed', description: friendlyError(e), variant: 'danger' });
      setSaving(false);
      setScreen('patterns');
      return;
    }
    setSaving(false);
    await startAnalysis();
  }

  function confirmPatterns() {
    return runAnalysisFor(patterns, vertical);
  }

  async function startAnalysis() {
    setScreen('analyzing');
    setError(null);
    setAnalyzeSteps({});
    try {
      const { token } = await ca.analyzeInit(id);
      const es = new EventSource(ca.analyzeStreamUrl(id, token));
      esRef.current = es;
      es.addEventListener('step', (e) => {
        const d = JSON.parse(e.data);
        setAnalyzeSteps((prev) => ({ ...prev, [d.id]: d.message }));
      });
      es.addEventListener('ready', async () => {
        try {
          const full = await ca.getFullAnalysis(id);
          setAnalysis(full);
          setScreen('results');
        } catch (e) {
          setError(e.message);
          setScreen('patterns');
        }
      });
      es.addEventListener('fail', (e) => {
        const d = JSON.parse(e.data);
        setError(d.message);
        setScreen('patterns');
      });
      es.addEventListener('done', () => es.close());
      es.onerror = () => es.close();
    } catch (e) {
      setError(e.message);
      setScreen('patterns');
    }
  }

  // Archive / restore a topic for this client. The report changes at once and
  // is reloaded from the server once it answers; on an error it goes back to
  // exactly what it was.
  async function archiveTopic(cluster, reason = null) {
    const before = analysis;
    setAnalysis((prev) => withClusterArchived(prev, cluster));
    try {
      await projectsApi.archiveCluster(project.platformProjectId, cluster.id, reason || null);
      const full = await ca.getFullAnalysis(id).catch(() => null);
      if (full) setAnalysis(full);
      toast.add({ title: 'Topic archived', description: `“${cluster.name}” is left out of the Hub & Spoke score and lists.` });
    } catch (e) {
      setAnalysis(before);
      toast.add({ title: 'Could not archive topic', description: friendlyError(e), variant: 'danger' });
    }
  }

  async function restoreTopic(topic) {
    const before = analysis;
    setAnalysis((prev) => withTopicRestored(prev, topic.key));
    try {
      await projectsApi.restoreCluster(project.platformProjectId, topic.key);
      const full = await ca.getFullAnalysis(id).catch(() => null);
      if (full) setAnalysis(full);
      toast.add({ title: 'Topic restored', description: `“${topic.name || 'The topic'}” counts in the Hub & Spoke score again.` });
    } catch (e) {
      setAnalysis(before);
      toast.add({ title: 'Could not restore topic', description: friendlyError(e), variant: 'danger' });
    }
  }

  async function downloadExport(format) {
    setExportingFormat(format);
    try {
      const { blob, filename } = await ca.exportFile(id, format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      toast.add({ title: 'Export failed', description: friendlyError(e), variant: 'danger' });
    } finally {
      setExportingFormat(null);
    }
  }

  const totalUrls = patterns.reduce((sum, p) => sum + p.count, 0);
  const selectedUrls = patterns.filter((p) => p.included).reduce((sum, p) => sum + p.count, 0);

  const progressSteps = DISCOVER_STEPS
    .filter((s) => steps[s.id])
    .map((s) => ({ label: s.label, status: steps[s.id]?.status === 'done' ? 'done' : 'active' }));

  const lastSeenAnalyzeIndex = ANALYZE_STEPS.reduce((last, s, i) => (analyzeSteps[s.id] !== undefined ? i : last), -1);
  const currentAnalyzeStageId = lastSeenAnalyzeIndex >= 0 ? ANALYZE_STEPS[lastSeenAnalyzeIndex].id : null;
  const analyzeProgressSteps = ANALYZE_STEPS.map((s, i) => ({
    label: s.label,
    status: i < lastSeenAnalyzeIndex ? 'done' : i === lastSeenAnalyzeIndex ? 'active' : 'pending',
  }));

  const pageById = useMemo(() => new Map((analysis?.pages || []).map((p) => [p.id, p])), [analysis]);
  const estimatedCount = analysis?.pages.filter((p) => p.estimated).length || 0;
  const meanHealth = analysis?.clusters.length
    ? Math.round(analysis.clusters.reduce((s, c) => s + (c.health || 0), 0) / analysis.clusters.length)
    : 0;

  const orphanCount = analysis?.pages.filter((p) => (p.flags || []).includes('orphan')).length || 0;
  const totalSpokes = analysis?.clusters.reduce((s, c) => s + c.spokeIds.length, 0) || 0;
  const pctUnassigned = analysis
    ? Math.round((100 * analysis.unassignedPages.length) / Math.max(1, analysis.pages.length))
    : 0;

  // A project-linked analysis clusters only the crawl's informational pages and
  // records what it left out. Said next to the page count, because "12 pages
  // analysed" on a 590-page site reads as a broken crawl unless it says why.
  const selectionSummary = analysis?.selection?.summary || null;
  // "2 topics archived — excluded from this score", when the client archived any.
  const archivedNote = archivedScoreNote(analysis);
  // The figure with the archived topics counted, beside the one without
  // (HS-11): "74 (69 including 3 archived topics)". Only when every archived
  // topic in this analysis still carries its health; otherwise the note alone.
  const archivedIn = (analysis?.archivedClusters || []).filter((a) => a.inAnalysis);
  const withArchived = archivedIn.length && archivedIn.every((a) => Number.isFinite(a.health)) && analysis?.clusters
    ? Math.round(
      (analysis.clusters.reduce((sum, c) => sum + (c.health || 0), 0) + archivedIn.reduce((sum, a) => sum + a.health, 0))
        / (analysis.clusters.length + archivedIn.length),
    )
    : null;
  const archivedFigure = withArchived !== null
    ? `${meanHealth} (${withArchived} including ${archivedIn.length} archived topic${archivedIn.length === 1 ? '' : 's'})`
    : null;
  // Which formula scored this analysis (HS-02). Every analysis saved before the
  // stamp used the earlier method, so the current weights are quoted only for
  // one stamped with them.
  const currentMethod = isCurrentHubMethod(analysis?.healthVersion ?? analysis?.methodVersion ?? analysis?.meta?.methodVersion);

  return (
    <div style={{ maxWidth: 1000, margin: '0 auto' }}>
      <SectionHeader
        eyebrow="Build · Content Architect"
        // The client's own name, not the host the record was created with —
        // Soteri Skin's report was titled www.position2.com (UX-108).
        title={project?.platformProjectName || project?.name || 'Loading…'}
        subtitle={project?.domain}
      />

      {error && (
        <Card style={{ marginBottom: 20 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span style={{ color: 'var(--danger)', flex: 1, fontSize: 13 }}>{error}</span>
            <Button variant="secondary" size="sm" onClick={project?.platformProjectId ? () => navigate('/content-architect') : startDiscovery}>Retry</Button>
          </div>
        </Card>
      )}

      {screen === 'loading' && !error && <EmptyState title="Loading project…" />}

      {screen === 'discovering' && (
        <Card>
          <div style={{ marginBottom: 16 }}>
            <ProgressSteps steps={progressSteps.length ? progressSteps : [{ label: 'Starting…', status: 'active' }]} layout="vertical" />
          </div>
          {Object.entries(steps).map(([k, v]) => (
            <div key={k} style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 4 }}>{v.message}</div>
          ))}
        </Card>
      )}

      {screen === 'patterns' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {discoverMeta?.capped && (
            <Card style={{ background: 'var(--warning-soft)' }}>
              <div style={{ fontSize: 13 }}>
                Hit the <strong>{discoverMeta.capReason}</strong> limit while reading the sitemap — results may be a partial sample.
              </div>
            </Card>
          )}
          {discoverMeta?.skippedSitemaps?.length > 0 && (
            <Card>
              <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
                Skipped {discoverMeta.skippedSitemaps.length} sitemap file(s) that couldn't be read (media sitemaps, broken links, etc.) — this is normal.
              </div>
            </Card>
          )}

          <Card>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 12, color: 'var(--text-3)' }}>Detected vertical:</span>
                <select
                  value={vertical || 'other'}
                  onChange={(e) => setVertical(e.target.value)}
                  style={{ fontSize: 12, padding: '4px 8px', borderRadius: 'var(--r-md)', border: '1px solid var(--border-strong)', background: 'var(--card)', color: 'var(--text)' }}
                >
                  {VERTICAL_OPTIONS.map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>
                  Analyzing {selectedUrls.toLocaleString()} of {totalUrls.toLocaleString()} URLs
                </span>
                {/* Only reachable once an analysis exists — this screen is
                    otherwise a step the pipeline passes straight through, with
                    nothing to go back to. */}
                {analysis && (
                  <Button variant="secondary" size="sm" onClick={() => setScreen('results')} disabled={saving}>
                    Cancel
                  </Button>
                )}
                <Button size="sm" onClick={confirmPatterns} loading={saving} disabled={saving}>
                  {saving ? 'Saving…' : analysis ? 'Confirm & Re-run Analysis' : 'Confirm Patterns'}
                </Button>
              </div>
            </div>
          </Card>

          <DataTable
            columns={[
              {
                key: 'included', label: '', sortable: false, width: 40,
                render: (v, row) => (
                  <input type="checkbox" checked={!!v} onChange={() => toggleIncluded(row.pattern)} style={{ cursor: 'pointer' }} />
                ),
              },
              { key: 'pattern', label: 'Pattern', mono: true },
              { key: 'count', label: 'Count', align: 'right' },
              {
                key: 'classification', label: 'Classification',
                render: (v) => {
                  const meta = CLASSIFICATION_META[v] || { label: v, variant: 'neutral' };
                  return <Badge variant={meta.variant}>{meta.label}</Badge>;
                },
              },
              {
                key: 'examples', label: 'Examples', sortable: false, maxWidth: 380, wrap: true,
                render: (v) => (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    {(v || []).map((u) => <span key={u} style={{ fontSize: 11, color: 'var(--text-3)' }}>{u}</span>)}
                  </div>
                ),
              },
            ]}
            rows={patterns.map((p) => ({ id: p.pattern, ...p }))}
            striped
            emptyText="No patterns found."
          />

        </div>
      )}

      {screen === 'analyzing' && (
        <Card>
          <div style={{ marginBottom: 16 }}>
            <ProgressSteps steps={analyzeProgressSteps} layout="vertical" />
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
            {analyzeSteps[currentAnalyzeStageId] || 'Starting…'}
          </div>
        </Card>
      )}

      {screen === 'results' && analysis && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {/* Mean health and the run's own controls. The report below is about
              individual clusters; this is the one figure that is about the site,
              plus what you can do to the analysis as a whole. Overflow visible
              so the health "i" can open past the card's edge. */}
          <Card style={{ overflow: 'visible' }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', flexWrap: 'wrap', gap: 20 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 22, flexWrap: 'wrap', flex: '1 1 560px', minWidth: 0 }}>
                {/* The site figure: the ring, its rating, and the "i" with the formula. */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
                  <HealthDonut value={meanHealth} />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.1em', textTransform: 'uppercase', color: 'var(--text-3)' }}>
                        Hub &amp; spoke health
                      </span>
                      <InfoTip label="How hub and spoke health is scored">
                        <HealthExplainer meanHealth={meanHealth} clusterCount={analysis.clusters.length} unassigned={analysis.unassignedPages.length} archivedNote={archivedNote} currentMethod={currentMethod} />
                      </InfoTip>
                    </span>
                    <span
                      style={{
                        alignSelf: 'flex-start', fontSize: 12, fontWeight: 700, padding: '3px 10px', borderRadius: 999,
                        color: `var(--${healthVariant(meanHealth)})`,
                        background: `color-mix(in srgb, var(--${healthVariant(meanHealth)}) 14%, var(--card))`,
                      }}
                    >
                      {HEALTH_LABEL[healthVariant(meanHealth)]}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                      Average of {analysis.clusters.length} clusters
                      {analysis.unassignedPages.length > 0 && ` · ${analysis.unassignedPages.length} pages not in any topic, not counted`}
                    </span>
                    {archivedNote && (
                      <span style={{ fontSize: 12, color: 'var(--viz-warn)' }}>
                        {archivedFigure ? `${archivedFigure} · ${archivedNote}` : archivedNote}
                      </span>
                    )}
                  </div>
                </div>

                {/* Every figure the four KPI boxes used to carry, as tiles. */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(118px, 1fr))', gap: 10, flex: '1 1 520px', minWidth: 0 }}>
                  <MiniStat label="Pages analysed" value={analysis.pages.length} />
                  <MiniStat label="Clusters" value={analysis.clusters.length} />
                  <MiniStat label="Spokes mapped" value={totalSpokes} />
                  <MiniStat
                    label="Unassigned"
                    value={analysis.unassignedPages.length}
                    sub={`${pctUnassigned}% of pages`}
                    tone={analysis.unassignedPages.length ? 'warning' : null}
                  />
                  {/* Left out when orphans could not be assessed (the crawl did not
                      cover the whole site): an empty tile says nothing. */}
                  {!analysis.orphanDetectionWithheld && (
                    <MiniStat label="Orphaned" value={orphanCount} sub="no internal links in" tone={orphanCount ? 'danger' : null} />
                  )}
                </div>
              </div>
              <div {...HIDE} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {!project?.platformProjectId && <Button variant="secondary" size="sm" onClick={() => setScreen('patterns')}>Edit Pattern Selection</Button>}
                <Button variant="secondary" size="sm" onClick={project?.platformProjectId ? refreshProjectAnalysis : startAnalysis} loading={screen === 'analyzing'}>Re-run Analysis</Button>
                <Button size="sm" onClick={() => downloadExport('xlsx')} loading={exportingFormat === 'xlsx'} disabled={!!exportingFormat}>
                  Download Excel
                </Button>
                <Button variant="secondary" size="sm" onClick={() => downloadExport('md')} loading={exportingFormat === 'md'} disabled={!!exportingFormat}>
                  Download Markdown
                </Button>
              </div>
            </div>

            {/* Why the score is what it is: the clusters by health band, and how
                many have no hub page — the single biggest deduction (30 + 20). */}
            <ClusterHealthBar clusters={analysis.clusters} />

            {/* Notes about what this analysis covered. */}
            <div {...HIDE} style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 12 }}>
              {!selectionSummary && project?.platformProjectId ? (
                <Note kind="warn">This analysis includes every crawled page. Re-run it to cluster informational pages only.</Note>
              ) : null}
              <Note kind={estimatedCount > 0 ? 'info' : 'ok'}>
                {estimatedCount > 0
                  ? `${estimatedCount} page(s) were estimated from their URL rather than crawled.`
                  : 'Every page in this selection was fully crawled.'}
              </Note>
            </div>

            <div {...HIDE} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--border)', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: 'var(--text-3)' }}>Competitor domains:</span>
              <input
                type="text"
                value={competitorsText}
                onChange={(e) => setCompetitorsText(e.target.value)}
                placeholder="competitor1.com, competitor2.com"
                style={{ flex: '1 1 260px', minWidth: 200, fontSize: 12, padding: '5px 8px', borderRadius: 'var(--r-md)', border: '1px solid var(--border-strong)', background: 'var(--card)', color: 'var(--text)' }}
              />
              <Button variant="secondary" size="sm" onClick={saveCompetitors} loading={savingCompetitors}>Save</Button>
              <span style={{ fontSize: 10.5, color: 'var(--text-3)' }}>
                {competitorsFromProject
                  ? 'Filled in from this client’s competitor list. Save to use them for "Suggest new spokes" below.'
                  : 'Set once — used automatically by "Suggest new spokes" below, no need to re-enter.'}
              </span>
            </div>
          </Card>

          {analysis.crawlMeta?.sampled && (
            <Card {...HIDE} style={{ background: 'var(--warning-soft)' }}>
              <div style={{ fontSize: 12 }}>
                This site's confirmed selection was large enough to trigger sampling — only {analysis.crawlMeta.sampleSize} pages were fully crawled for real content;
                the rest were grouped by URL alone. See the Summary tab in the download for the exact breakdown.
              </div>
            </Card>
          )}

          <HubSpokeReport
            analysis={analysis}
            pageById={pageById}
            navigate={navigate}
            projectId={id}
            kbClient={kbClient}
            actionStatus={actionStatus}
            work={work}
            onWorkChanged={loadWork}
            onArchive={project?.platformProjectId ? archiveTopic : null}
            onRestore={project?.platformProjectId ? restoreTopic : null}
            onSuggestions={(clusterId, result) => setAnalysis((prev) => ({
              ...prev,
              spokeSuggestionsByCluster: { ...(prev.spokeSuggestionsByCluster || {}), [clusterId]: result },
            }))}
          />

          <div {...HIDE} style={{ fontSize: 11, color: 'var(--text-3)', textAlign: 'center' }}>
            For the full retire/refresh reasoning, excluded-page detail, and every column, download the Excel above.
          </div>
        </div>
      )}

      {/* Scoped to this project: the run label the server records is `project <id>`. */}
      <div {...HIDE} style={{ display: 'contents' }}>
        <ModuleRuns
          toolId="content-architect"
          title="Runs for this project"
          search={`project ${id}`}
          scopeNote="URL discovery, draft clustering, full analysis and exports for this project"
        />
      </div>
    </div>
  );
}

const HEALTH_LABEL = { success: 'Healthy', warning: 'Needs work', danger: 'Weak' };

// The "i" for hub & spoke health: what one cluster is scored on, and how the
// site figure is made from them. Weights are contentArchitect/config.js's
// CLUSTER_HEALTH_WEIGHTS (v2); bands are healthVariant's. An analysis scored
// with the earlier method is not explained with these weights (HS-02).
function HealthExplainer({ meanHealth, clusterCount, unassigned = 0, archivedNote = null, currentMethod = false }) {
  const rows = [
    ['Has a hub page', 30],
    ['Hub covers the cluster’s topic', 20],
    ['Hub and its pages link to each other', 30],
    ['Pages close to the homepage', 20],
  ];
  return (
    <>
      <strong style={{ color: 'var(--text)', fontSize: 13.5 }}>How hub &amp; spoke health is scored</strong>
      <span>How well the site’s content is organised into topic clusters, each led by a hub page.</span>
      {currentMethod ? (
        <>
          <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--text-3)' }}>
            Each cluster, out of 100
          </span>
          <span style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {rows.map(([label, pts]) => (
              <span key={label} style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) 60px 30px', alignItems: 'center', gap: 8 }}>
                <span>{label}</span>
                <span style={{ height: 5, borderRadius: 999, background: 'var(--border)', overflow: 'hidden' }}>
                  <span style={{ display: 'block', height: '100%', width: `${(pts / 30) * 100}%`, background: 'var(--primary)', borderRadius: 999 }} />
                </span>
                <span style={{ textAlign: 'right', fontWeight: 600, fontFamily: 'var(--font-mono)' }}>{pts}</span>
              </span>
            ))}
          </span>
          <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
            Linking counts the pages that link up to the hub and the pages the hub links down to; links between
            the other pages don’t matter. A hub the analysis only suggests, or a glossary index, earns half the hub
            points until confirmed. Closeness is full marks at the homepage and falls to zero at 8 clicks deep,
            measured along links rather than the sitemap.
          </span>
        </>
      ) : (
        <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
          {EARLIER_HUB_METHOD_TEXT}
        </span>
      )}
      <span style={{
        padding: '8px 10px', borderRadius: 8, background: 'var(--surface-2, var(--surface))',
        border: '1px solid var(--border)', fontSize: 12.5, color: 'var(--text)', fontWeight: 600,
      }}>
        This analysis: the average of {clusterCount} clusters = {meanHealth}
      </span>
      {unassigned > 0 && (
        <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
          {unassigned} page{unassigned === 1 ? '' : 's'} joined no cluster. They don’t lower the figure, which only
          averages clusters; they’re listed under Unassigned.
        </span>
      )}
      {archivedNote && (
        <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
          {archivedNote}: the client doesn’t target them, so they are left out as if they didn’t exist.
          They’re listed under Archived topics.
        </span>
      )}
      <span style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 11.5 }}>
        <span><span style={{ color: 'var(--success)', fontWeight: 700 }}>80+</span> Healthy</span>
        <span><span style={{ color: 'var(--warning)', fontWeight: 700 }}>60–79</span> Needs work</span>
        <span><span style={{ color: 'var(--danger)', fontWeight: 700 }}>&lt;60</span> Weak</span>
      </span>
    </>
  );
}

/** One figure about the analysis as a small tile. */
function MiniStat({ label, value, sub = null, tone = null, title }) {
  const color = tone ? `var(--${tone})` : 'var(--text)';
  return (
    <div title={title} style={{
      display: 'flex', flexDirection: 'column', gap: 3, padding: '10px 12px', borderRadius: 10,
      background: 'var(--surface)', border: '1px solid var(--border)', minWidth: 0,
    }}>
      <span style={{ fontSize: 10.5, fontWeight: 600, letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--text-3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
      <span style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.1, color }}>{value}</span>
      {sub && <span style={{ fontSize: 11, color: 'var(--text-3)' }}>{sub}</span>}
    </div>
  );
}

/** Clusters by health band as one bar, with how many have no hub page. */
function ClusterHealthBar({ clusters = [] }) {
  if (!clusters.length) return null;
  const bands = [
    { key: 'success', label: 'Healthy', range: '80+', n: clusters.filter((c) => healthVariant(c.health || 0) === 'success').length },
    { key: 'warning', label: 'Needs work', range: '60–79', n: clusters.filter((c) => healthVariant(c.health || 0) === 'warning').length },
    { key: 'danger', label: 'Weak', range: 'under 60', n: clusters.filter((c) => healthVariant(c.health || 0) === 'danger').length },
  ];
  const noHub = clusters.filter((c) => c.isGap).length;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.1em', textTransform: 'uppercase', color: 'var(--text-3)' }}>
          Cluster health scores
        </span>
        {noHub > 0 && (
          <span style={{ fontSize: 12, color: 'var(--danger)', fontWeight: 600 }}>
            {noHub} of {clusters.length} clusters have no hub page — the biggest drag on the score
          </span>
        )}
      </div>
      <div style={{ display: 'flex', height: 10, borderRadius: 999, overflow: 'hidden', gap: 2, background: 'var(--border)' }}>
        {bands.filter((b) => b.n > 0).map((b) => (
          <span key={b.key} title={`${b.n} ${b.label.toLowerCase()}`} style={{ width: `${(b.n / clusters.length) * 100}%`, background: `var(--${b.key})` }} />
        ))}
      </div>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        {bands.map((b) => (
          <span key={b.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-2)' }}>
            <span style={{ width: 9, height: 9, borderRadius: 3, background: `var(--${b.key})` }} />
            <strong style={{ color: 'var(--text)' }}>{b.n}</strong> {b.label.toLowerCase()}
            <span style={{ color: 'var(--text-3)' }}>({b.range})</span>
          </span>
        ))}
      </div>
    </div>
  );
}

/** A one-line note with an icon for its kind. */
function Note({ kind = 'info', children }) {
  const color = kind === 'warn' ? 'var(--warning)' : kind === 'ok' ? 'var(--success)' : 'var(--text-3)';
  const icon = {
    warn: <><path d="M12 3l9.5 17h-19z" /><path d="M12 10v4M12 17v.5" /></>,
    ok: <><circle cx="12" cy="12" r="9" /><path d="M8 12.5l2.8 2.8L16.5 9.5" /></>,
    info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.5" /></>,
  }[kind];
  return (
    <div role={kind === 'warn' ? 'note' : undefined} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12, color: kind === 'warn' ? 'var(--warning)' : 'var(--text-2)', lineHeight: 1.45 }}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, marginTop: 1 }} aria-hidden="true">{icon}</svg>
      <span>{children}</span>
    </div>
  );
}

function HealthDonut({ value }) {
  const color = `var(--${healthVariant(value)})`;
  return (
    <div style={{
      position: 'relative', width: 112, height: 112, flexShrink: 0, borderRadius: '50%',
      background: `conic-gradient(${color} ${value * 3.6}deg, var(--border) 0)`,
    }}>
      <div style={{
        position: 'absolute', inset: 10, borderRadius: '50%', background: 'var(--card)',
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 1,
      }}>
        <span style={{ fontSize: 32, fontWeight: 700, color, lineHeight: 1 }}>{value}</span>
        <span style={{ fontSize: 10, letterSpacing: '.08em', color: 'var(--text-3)' }}>/ 100</span>
      </div>
    </div>
  );
}
