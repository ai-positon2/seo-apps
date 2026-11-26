// CrawlScope API client. Mirrors server/modules/crawlScope/api/routes.js.
//
// The standalone CrawlScope browser client authenticated with a Supabase Auth
// bearer token, and had to pass it as ?access_token= on the SSE route because
// EventSource cannot set headers. Here the session is the app's httpOnly cookie,
// which EventSource sends on its own, so the stream URL carries no credentials.

const BASE = '/api/crawl-scope';

async function req(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    ...options,
  });
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return res.json();
}

export const cs = {
  // Static reference data: the rule catalog (id, title, category, severity,
  // detection, recommendation) every screen needs to name a finding.
  catalog: () => req('/catalog'),
  // The caps this workspace's crawls run under, so a form can state the real
  // ceiling rather than a hardcoded one.
  limits: () => req('/limits'),

  // ── Runs ──────────────────────────────────────────────────────────────────
  // A manual crawl executes in the web process, so it starts immediately and is
  // followed live on the stream below.
  startRun: (body) => req('/runs', { method: 'POST', body: JSON.stringify(body) }),
  runs: ({ limit = 50, projectId = null } = {}) => {
    const q = new URLSearchParams();
    if (limit) q.set('limit', String(limit));
    if (projectId) q.set('projectId', projectId);
    return req(`/runs?${q}`);
  },
  run: (id) => req(`/runs/${id}`),
  results: (id, { offset = 0, limit = 500 } = {}) =>
    req(`/runs/${id}/results?offset=${offset}&limit=${limit}`),
  // Every stored result row of a FINISHED run, in one compressed response. A
  // live run's rows come from the stream below instead.
  allResults: (id) => req(`/runs/${id}/results?all=1`).then((r) => r.results || []),
  streamUrl: (id) => `${BASE}/runs/${id}/stream`,

  pause: (id) => req(`/runs/${id}/pause`, { method: 'POST' }),
  resume: (id) => req(`/runs/${id}/resume`, { method: 'POST' }),
  stop: (id) => req(`/runs/${id}/stop`, { method: 'POST' }),

  // ── PageSpeed Insights (on-demand, one page at a time) ───────────────────
  // POST kicks the check off and returns immediately (it can take 15-90s
  // server-side); poll the status endpoint until it reports "done" or
  // "error". See api/routes.js for why this isn't a single blocking call.
  checkPageSpeed: (id, url) =>
    req(`/runs/${id}/results/pagespeed`, { method: 'POST', body: JSON.stringify({ url }) }),
  pageSpeedStatus: (id, url) =>
    req(`/runs/${id}/results/pagespeed/status?url=${encodeURIComponent(url)}`),

  // ── Suggested fixes (on request, a batch of findings at a time) ──────────
  // Returns { fixes: { [findingId]: fix }, errors: { [findingId]: message } }.
  suggestFixes: (id, findingIds) =>
    req(`/runs/${id}/ai-fixes`, { method: 'POST', body: JSON.stringify({ findingIds }) }),

  // Marks findings as a priority (true) or clears the mark (false).
  savePriorities: (id, findingIds, priority) =>
    req(`/runs/${id}/priorities`, { method: 'PATCH', body: JSON.stringify({ findingIds, priority }) }),

  // ── Issue review ──────────────────────────────────────────────────────────
  // Findings come back with their persisted review status and notes merged in;
  // anything never touched reads as "Needs review".
  /**
   * Every finding for a run, with its review state merged in.
   *
   * Reads crawl_run_finding_instances (migration 0023), falling back to the
   * legacy crawl_runs.summary.findings for runs finalized before it shipped.
   *
   * The rollup endpoint that used to live here is gone. It existed because the
   * findings were embedded in one JSONB column that could not be written or
   * read at scale — the crawl-completion UPDATE was timing out on a ~2,600-page
   * site and the report received nothing. That is fixed at the source now:
   * instances are chunk-inserted into their own table, so this endpoint can
   * simply return them.
   */
  //
  // Asked for with each rule's recommendation and description sent once
  // (`texts=shared`) rather than on every instance, and put back here, so the
  // caller receives the same finding objects as before.
  findings: (id) => req(`/runs/${id}/findings?texts=shared`).then(inflateFindingTexts),
  /**
   * Persists review decisions — one row or a bulk batch, same endpoint.
   * `reviews` is [{ findingId, reviewStatus, reviewerNotes }]; the server
   * rejects ids this run did not produce and caps a request at 5,000 rows.
   */
  saveReviews: (id, reviews) =>
    req(`/runs/${id}/findings`, { method: 'PATCH', body: JSON.stringify({ reviews }) }),

  // ── Projects (scheduled crawls) ───────────────────────────────────────────
  projects: () => req('/projects'),
  createProject: (body) => req('/projects', { method: 'POST', body: JSON.stringify(body) }),
  updateProject: (id, patch) =>
    req(`/projects/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteProject: (id) => req(`/projects/${id}`, { method: 'DELETE' }),
  runProjectNow: (id) => req(`/projects/${id}/run`, { method: 'POST' }),

  // ── Report download ───────────────────────────────────────────────────────
  // The server either redirects to a signed Storage URL (workbook already built
  // and nothing reviewed since) or streams a freshly built one. `fetch` follows
  // the redirect either way, so both land here as a blob.
  reportUrl: (id) => `${BASE}/runs/${id}/report.xlsx`,
  downloadReport: async (id) => {
    const res = await fetch(`${BASE}/runs/${id}/report.xlsx`, { credentials: 'include' });
    if (!res.ok) {
      let msg = `Download failed (${res.status})`;
      try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const match = (res.headers.get('Content-Disposition') || '').match(/filename="?([^"]+)"?/);
    return { blob, filename: match ? match[1] : 'crawlscope-audit.xlsx' };
  },
};

/**
 * Puts each finding's recommendation and description back from the response's
 * shared `texts` (server crawlScope/api/findingTexts.js). A response without
 * `texts` is returned as it came.
 */
export function inflateFindingTexts(response) {
  const texts = response?.texts;
  if (!Array.isArray(texts) || !Array.isArray(response.findings)) return response;
  const findings = response.findings.map((f) => {
    const { recommendationRef, descriptionRef, ...rest } = f;
    if (recommendationRef !== undefined) rest.recommendation = texts[recommendationRef];
    if (descriptionRef !== undefined) rest.description = texts[descriptionRef];
    return rest;
  });
  const { texts: _texts, ...out } = response;
  return { ...out, findings };
}

// Shared by the report download and the CSV export.
export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
