// ── Project-scoped module evidence (PRD phase 3) ─────────────────────────────
//
// The one place a non-CrawlScope module's result becomes something a project
// dashboard can read. Backed by project_module_runs (migration 0012).
//
// Three rules this file exists to enforce, in one place rather than four:
//
//   1. A score is the MODULE'S OWN, or it is null. `scoreBasis` names the
//      methodology in words and is required whenever a score is present, so a
//      number on the dashboard can always be traced to something that computed
//      it. PRD §6.2 forbids inventing a new scoring methodology here, and a
//      module without a rubric (on-page, competitor) stores null — never zero,
//      which §16.11 also forbids.
//
//   2. A run is recorded BEFORE the work starts and closed out after, so a
//      module that crashes or a server that restarts leaves a 'running' row that
//      the sweeper can fail honestly. The alternative — write only on success —
//      makes a crash indistinguishable from never having run.
//
//   3. Findings are normalised to the same shape crawl_run_findings uses
//      ({ ruleId, title, severity, category, count, detail }), so one card
//      component renders CrawlScope and every other module without branching.

const db = require('../../services/db');
const auditEvents = require('../../services/auditEvents');
const agentScore = require('../../checks/agentReadinessScore');
const codeVersion = require('../../services/codeVersion');

/**
 * A run payload with the commit that wrote it (`codeVersion`), so a run can
 * always be traced to the build that scored it (SG-2). Only an object payload
 * is stamped: a null one stays null, since readers take a payload to mean a
 * stored report.
 */
function stamped(payload) {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? { ...payload, codeVersion: codeVersion.codeVersion() }
    : payload;
}

// 'ai_visibility_prompts' is not a module with a card and a score — it is the
// prompt-set GENERATION job (server/modules/aiVisibility/generate.js), which
// spends money over minutes just like a module run and reuses this table's
// start/complete/fail machinery for exactly that reason. It is deliberately
// absent from moduleRunners.RUNNABLE / DEFAULT_AUDIT_MODULES / overview.MODULES
// — the only door to it is the aiVisibility router, not the generic
// POST /api/projects/:id/modules/:key/run route (which only requires
// 'startRun', a capability contributors hold; generation needs
// 'editProjectSettings').
const MODULE_KEYS = ['seo_geo', 'agent_readiness', 'competitor', 'hub_spoke', 'ai_visibility', 'ai_visibility_prompts',
  // The API-based sibling of ai_visibility (modules/aiVisibilityLite). Separate
  // keys so its runs, its evidence and its 30-run budget stay independent of
  // the scraped module's — the two measure different things and a shared key
  // would merge them on the dashboard.
  'ai_visibility_lite', 'ai_visibility_lite_setup'];
const TERMINAL = ['completed', 'failed', 'cancelled', 'insufficient_data'];

// A stored payload holds the module's OWN report, so its page can render exactly
// what an individual run renders rather than a summary of it.
//
// Sized from measurement, not guesswork: a SEO & GEO result with 252 checks and
// its AI analysis is ~94 KB, an on-page audit ~33 KB, agent readiness ~11 KB.
// The cap sits well above the largest of those so a site with more checks than
// this one does not silently lose its report — trimPayload replaces the WHOLE
// payload with a stub, which would leave the page with nothing to show.
//
// Cheap to carry: the dashboard never reads this column (latestByModule projects
// only payload->>note), so the size is paid for once, by the one page that wants
// the full report.
const MAX_PAYLOAD_CHARS = 400_000;

// Severity vocabulary shared with CrawlScope, so counts mean the same thing on
// every card. Anything a module reports outside this set is mapped, not dropped.
const SEVERITIES = ['error', 'warning', 'notice', 'info'];

function fail(where, error) {
  throw new Error(`[moduleEvidence.${where}] ${error.message || error}`);
}

function notConfigured() {
  return Object.assign(
    new Error('Module evidence needs the database configured (DATABASE_URL).'),
    { status: 503, code: 'not_configured' },
  );
}

/** Maps a module's own severity word onto the shared vocabulary. */
function normalizeSeverity(value) {
  const v = String(value || '').toLowerCase();
  if (['error', 'fail', 'failed', 'critical', 'blocker'].includes(v)) return 'error';
  if (['warning', 'warn', 'medium', 'moderate'].includes(v)) return 'warning';
  if (['notice', 'low', 'minor', 'info_needed', 'manual'].includes(v)) return 'notice';
  if (['info', 'pass', 'passed', 'ok', 'good'].includes(v)) return 'info';
  return 'notice';
}

/**
 * Normalises one finding. `count` is how many things the finding applies to —
 * URLs, pages, checks — and defaults to 1 rather than 0, because a finding that
 * applies to nothing should not have been reported.
 */
function normalizeFinding(raw, index) {
  const severity = normalizeSeverity(raw.severity ?? raw.status);
  const count = Number(raw.count);
  return {
    ruleId: String(raw.ruleId || raw.id || raw.checkId || `finding-${index + 1}`),
    title: String(raw.title || raw.label || raw.name || raw.ruleId || 'Finding'),
    severity,
    category: raw.category ? String(raw.category) : null,
    count: Number.isFinite(count) && count > 0 ? Math.floor(count) : 1,
    detail: raw.detail ?? raw.description ?? raw.evidence ?? null,
    recommendation: raw.recommendation ?? raw.fix ?? null,
  };
}

/** Severity counts derived from the findings, so the two can never disagree. */
function countsFor(findings) {
  const counts = { error: 0, warning: 0, notice: 0, info: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] || 0) + 1;
  return counts;
}

function trimPayload(payload) {
  if (payload === undefined || payload === null) return { payload: null, truncated: false };
  try {
    const json = JSON.stringify(payload);
    if (json.length <= MAX_PAYLOAD_CHARS) return { payload, truncated: false };
    // Keep something usable rather than nothing: the top-level keys tell a
    // reader what was dropped, and the run is still linked to the module that
    // can regenerate it.
    return {
      payload: {
        _truncated: true,
        chars: json.length,
        keys: payload && typeof payload === 'object' ? Object.keys(payload) : null,
      },
      truncated: true,
    };
  } catch {
    return { payload: { _unserializable: true }, truncated: true };
  }
}

/**
 * Audits a module-run event from an access context.
 *
 * Not auditEvents.recordFor(): that one takes an Express `req` and reads
 * req.user.*, so handing it an access context would silently record an event
 * with no actor at all — a trail entry that says something happened but not who
 * did it is worse than useless in a review.
 *
 * Fire-and-forget, like the rest of the trail: a failed audit write must not
 * fail the module run the user asked for.
 */
function auditRun(access, action, extra) {
  auditEvents.record({
    workspaceId:  access.workspaceId || access.project?.workspace_id || null,
    projectId:    access.project?.id || null,
    actorUserId:  access.userId || null,
    actorEmail:   access.actorEmail || null,
    actorRole:    access.role || null,
    action,
    source:       'projects.moduleEvidence',
    ...extra,
  });
  // A run opened or closed changes the project's overview: no /overview after
  // this joins a build that started before it. Required lazily (overview
  // requires this module).
  try {
    require('./overview').markProjectChanged(access?.project?.id);
  } catch (error) {
    console.error('[projects.moduleEvidence.markProjectChanged]', error.message);
  }
}

function assertModuleKey(moduleKey) {
  if (!MODULE_KEYS.includes(moduleKey)) {
    throw Object.assign(
      new Error(`Unknown module: ${moduleKey}. Expected one of ${MODULE_KEYS.join(', ')}.`),
      { status: 400 },
    );
  }
}

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * Opens a run row before the module does any work.
 *
 * @param {object}  input
 * @param {object}  input.access     from projectAccess.requireProject
 * @param {string}  input.moduleKey
 * @param {string} [input.targetUrl]
 * @param {string} [input.trigger]   'manual' | 'schedule' | 'audit_all'
 */
async function startRun({
  access, moduleKey, targetUrl = null, trigger = 'manual', pageBudget = null,
  followingCrawlRunId = null,
}) {
  if (!db.isDatabaseConfigured()) throw notConfigured();
  assertModuleKey(moduleKey);

  const project = access.project;
  const allowance = allowanceMinutes(moduleKey, { pageBudget });

  let data;
  try {
    data = await db.insertOne('project_module_runs', {
      project_id: project.id,
      workspace_id: project.workspace_id || null,
      module_key: moduleKey,
      status: 'running',
      trigger,
      target_url: targetUrl,
      country_code: project.country_code || null,
      created_by: access.userId || null,
      // The run carries its own clock. Written here, at the only moment the page
      // budget is known for certain, so raising the budget later cannot make the
      // sweeper kill work that is legitimately still running. Replaced by the
      // real payload when the run completes, which is exactly when it stops
      // mattering.
      payload: {
        deadlineAt: new Date(Date.now() + allowance * 60_000).toISOString(),
        allowanceMinutes: allowance,
        pageBudget: pageBudget ?? null,
        // The crawl this run is following, recorded when it opens so the
        // dashboard can explain a run that has audited nothing YET. Without it a
        // card cannot tell "waiting ten minutes for a queued crawl" from
        // "started and stuck", and it said "Starting the first page" for both.
        followingCrawlRunId,
        codeVersion: codeVersion.codeVersion(),
      },
    });
  } catch (error) {
    fail('startRun', error);
  }

  auditRun(access, auditEvents.ACTIONS.MODULE_RUN_STARTED, {
    entityType: 'project_module_run',
    entityId: data.id,
    newState: { moduleKey, targetUrl, trigger },
  });

  return data;
}

/**
 * Closes a run with its result.
 *
 * `score` must be accompanied by `scoreBasis`; passing a score without one is a
 * programming error here rather than a DB error later, because the check
 * constraint's message would not say why it matters.
 */
async function completeRun({
  access, runId, score = null, scoreMax = 100, scoreBasis = null, band = null,
  findings = [], payload = null, status = 'completed', counts = null,
}) {
  if (!db.isDatabaseConfigured()) throw notConfigured();

  const hasScore = score !== null && score !== undefined && Number.isFinite(Number(score));
  if (hasScore && !scoreBasis) {
    throw new Error(
      '[moduleEvidence.completeRun] a score needs a scoreBasis naming the methodology that '
      + 'produced it — an unattributable number on a dashboard cannot be defended later (PRD §6.2).',
    );
  }

  const normalized = (Array.isArray(findings) ? findings : []).map(normalizeFinding);
  const { payload: trimmed, truncated } = trimPayload(stamped(payload));

  let data;
  try {
    const rows = await db.updateWhere('project_module_runs', {
      status,
      score: hasScore ? Number(score) : null,
      score_max: hasScore ? Number(scoreMax) : null,
      score_basis: hasScore ? scoreBasis : null,
      band,
      // A per-page run passes its pages' summed counts (aggregatePages): its
      // findings are merged by rule, so counting them gives "4 rules" where the
      // pages carry 25 errors between them.
      counts: counts && typeof counts === 'object' ? { ...countsFor([]), ...counts } : countsFor(normalized),
      findings: normalized,
      payload: trimmed,
      payload_truncated: truncated,
      finished_at: new Date().toISOString(),
    }, { id: runId }, { returning: '*' });
    if (rows.length !== 1) throw new Error(`expected exactly one row, got ${rows.length}`);
    [data] = rows;
  } catch (error) {
    fail('completeRun', error);
  }

  auditRun(access, auditEvents.ACTIONS.MODULE_RUN_COMPLETED, {
    entityType: 'project_module_run',
    entityId: runId,
    newState: {
      status,
      score: data.score,
      scoreBasis: data.score_basis,
      findings: normalized.length,
    },
  });

  return data;
}

/**
 * Re-derives a per-page run's rollup from its page runs, in place.
 *
 * The displayed score for these three modules is the arithmetic mean of the
 * pages in the report. That was true at the moment the run closed and then
 * stopped being true the second anyone added a page to it: the child row was
 * written, the parent kept the old average, and the report showed a mean that
 * did not match the pages listed under it.
 *
 * So adding, re-running or removing a page calls this, and the parent is
 * recomputed from the children rather than adjusted. Recomputing is the only
 * version that cannot drift — an incremental update has to get the arithmetic
 * right every time, this one only has to read the rows.
 *
 * @param {string} runId
 * @param {string} basis  the methodology sentence for one page's score (§6.2)
 */
async function refreshRunAggregate(runId, { basis = null } = {}) {
  if (!db.isDatabaseConfigured()) throw notConfigured();

  // With their findings: the rollup merges them, and without them this wrote the
  // parent back with no findings and all-zero counts — Soteri's card read
  // "0 error" over five pages carrying 25 (UX-138).
  const pageRuns = await pageRunsForRun(runId, { withFindings: true });
  const rollup = aggregatePages(pageRuns);
  const normalized = (rollup.findings || []).map(normalizeFinding);

  let current;
  try {
    current = await db.maybeOne(
      `select payload, score_basis from project_module_runs where id = $1`, [runId]);
  } catch (error) {
    fail('refreshRunAggregate(read)', error);
  }

  const hasScore = rollup.mean !== null;
  // The page count is always rebuilt from the pages; only the methodology tail
  // is kept from the old sentence when the caller has not supplied one. Keeping
  // the whole old sentence left "Mean of 5" over a mean of 4 (UX-205).
  const scoreBasis = hasScore
    ? rollupBasis(rollup, basis || basisTail(current?.score_basis))
    : null;

  const payload = {
    ...(current?.payload || {}),
    pagesAudited: rollup.totalPages,
    pagesScored: rollup.scoredPages,
    pagesFailed: rollup.failedPages,
    pages: pageRuns.map((p) => ({
      pageRunId: p.id,
      url: p.url,
      status: p.status,
      score: p.score === null || p.score === undefined ? null : Number(p.score),
      band: p.band || null,
      counts: p.counts || {},
    })),
  };

  const { payload: trimmed, truncated } = trimPayload(stamped(payload));

  let data;
  try {
    const rows = await db.updateWhere('project_module_runs', {
      score: hasScore ? rollup.mean : null,
      score_max: hasScore ? 100 : null,
      score_basis: scoreBasis,
      band: rollupBand(rollup),
      // The pages' own counts summed, the same numbers the page picker lists.
      counts: rollup.counts,
      findings: normalized,
      payload: trimmed,
      payload_truncated: truncated,
    }, { id: runId }, { returning: '*' });
    if (rows.length !== 1) throw new Error(`expected exactly one row, got ${rows.length}`);
    [data] = rows;
  } catch (error) {
    fail('refreshRunAggregate', error);
  }
  return { run: data, rollup };
}

/** Closes a run that threw. The message is stored; the stack is not. */
async function failRun({ access, runId, error: runError }) {
  if (!db.isDatabaseConfigured()) throw notConfigured();

  const message = String(runError?.message || runError || 'The module run failed.').slice(0, 2000);
  let data;
  try {
    data = await db.one(
      `update project_module_runs
          set status = 'failed', error = $1, finished_at = $2
        where id = $3
        returning *`,
      [message, new Date().toISOString(), runId]
    );
  } catch (error) {
    fail('failRun', error);
  }

  auditRun(access, auditEvents.ACTIONS.MODULE_RUN_FAILED, {
    entityType: 'project_module_run',
    entityId: runId,
    newState: { error: message },
  });

  return data;
}

// ── Reads ───────────────────────────────────────────────────────────────────

/**
 * The newest run per module for one project — what the audit profile reads.
 *
 * Returns a Map keyed by module_key. Both the newest terminal run and any run
 * still in flight are returned, because "running" is a state the card must be
 * able to show rather than looking like "never run".
 */
async function latestByModule(projectId) {
  if (!db.isDatabaseConfigured()) return new Map();

  // `note` and `reportRef` are projected out of the payload rather than
  // selecting the payload itself: a payload now runs to hundreds of kilobytes
  // (it holds the module's own report), and six of them per dashboard load to
  // read one sentence and one id would be absurd.
  //
  // That sentence is the whole point of the state — "Content Architect has no
  // project for this domain yet" is actionable where "insufficient data" is not.
  //
  // A Content Architect ref is kept only if its analysis still exists. Before
  // 0032 the analysis was a file on whichever machine ran the job, while the run
  // row went to the shared database, so a run done elsewhere names an analysis
  // that was never imported, and "View report" went to a 404. In that case the
  // ref becomes the analysis linked to this project now, the one the tool page's
  // "Open analysis" opens, so the card still goes straight to a report. With
  // neither, it is null and the card opens the tool page. Both lookups are in
  // this query rather than a second one, since the dashboard runs it on every
  // poll: a primary-key probe and a unique-index probe per hub_spoke row.
  // Competitor refs are left alone: that page already ignores an id it cannot
  // resolve.
  //
  // "Exists" means the analysis exists, not just the Content Architect project
  // row: a project whose analysis was lost kept its ref, so the card promised a
  // report that opened on "Not started" (UX-145). hubSpokeReportMissing below
  // turns such a run into "re-run needed".
  //
  // Per-page runs also carry their page list's sums (pageRollup), from the
  // payload's own page summaries, so reconcilePageRun can correct a parent row
  // that older code closed with zero counts or a stale page count.
  let data;
  try {
    data = await db.rows(
      `select id, module_key, status, trigger, target_url, country_code,
              score, score_max, score_basis, band, counts, findings, error,
              started_at, finished_at, created_at,
              payload->>'note' as "note",
              payload->>'cardNote' as "cardNote",
              payload->>'interrupted' as "interrupted",
              payload->>'reason' as "reason",
              payload->>'codeVersion' as "codeVersion",
              case
                when module_key = 'hub_spoke' then coalesce(
                  (select ca.id from content_architect_projects ca
                    where ca.id = runs.payload->>'reportRef'
                      and exists (select 1 from content_architect_artifacts a
                                   where a.project_id = ca.id and a.kind = 'full_analysis')),
                  (select ca.id from content_architect_projects ca
                    where ca.platform_project_id = runs.project_id
                      and exists (select 1 from content_architect_artifacts a
                                   where a.project_id = ca.id and a.kind = 'full_analysis'))
                )
                else payload->>'reportRef'
              end as "reportRef",
              case
                when module_key in ('seo_geo', 'agent_readiness')
                 and jsonb_typeof(payload->'pages') = 'array' then (
                  select jsonb_build_object(
                    'total', count(*),
                    'scored', count(*) filter (where jsonb_typeof(p->'score') = 'number'),
                    ${SEVERITIES.map((s) => `'${s}', coalesce(sum(case when jsonb_typeof(p->'counts'->'${s}') = 'number'
                      then (p->'counts'->>'${s}')::numeric end), 0)`).join(',\n                    ')})
                    from jsonb_array_elements(runs.payload->'pages') p
                )
              end as "pageRollup"
         from (
           -- The newest finished run and the newest in-flight run OF EACH
           -- MODULE. This read the newest 120 runs across every module, so a
           -- burst from one module pushed the others out: 210 Hub and Spoke
           -- runs left Eventgroove's SEO & GEO (89), Agent Readiness (28) and
           -- AI Visibility (20) cards reading "Not run for this project yet".
           select r.*,
                  row_number() over (
                    partition by r.module_key, (r.status = any($2))
                    order by r.created_at desc
                  ) as rn
             from project_module_runs r
            where r.project_id = $1
         ) runs
        where runs.rn = 1
        order by runs.created_at desc`,
      [projectId, TERMINAL]
    );
  } catch (error) {
    fail('latestByModule', error);
  }

  const byModule = new Map();
  for (const raw of data) {
    const { pageRollup, ...rest } = raw;
    const row = hubSpokeReportMissing(reconcilePageRun(rest, pageRollup || null));
    const entry = byModule.get(row.module_key) || { terminal: null, inFlight: null };
    if (TERMINAL.includes(row.status)) {
      if (!entry.terminal) entry.terminal = row;
    } else if (!entry.inFlight) {
      entry.inFlight = row;
    }
    byModule.set(row.module_key, entry);
  }

  // A parent closed with no findings over pages that carry them reads its top
  // findings from those pages, as its counts are above (UX-138).
  const terminals = [...byModule.values()].map((e) => e.terminal).filter(Boolean);
  const filled = await withPageFindings(terminals);
  for (const entry of byModule.values()) {
    if (entry.terminal) entry.terminal = filled.get(entry.terminal.id) || entry.terminal;
  }

  // An Agent Readiness score stored under an older formula is re-scored from
  // its pages' stored checks (rescoreAgentRuns), so the card, the executive
  // summary and the report downloads all read the current formula.
  const agent = byModule.get('agent_readiness');
  if (agent?.terminal) [agent.terminal] = await rescoreAgentRuns([agent.terminal]);
  // SEO & GEO pages scored before the bot-wall detector and the v2 scoring,
  // the same way (rescoreSeoGeoRuns, SG-1/SG-2).
  const seoGeo = byModule.get('seo_geo');
  if (seoGeo?.terminal) [seoGeo.terminal] = await rescoreSeoGeoRuns([seoGeo.terminal]);

  // Hub and Spoke topics archived for this client are left out of its score,
  // counts and findings, on read (archivedClusters.js). The same row back when
  // nothing archived applies.
  const hubSpoke = byModule.get('hub_spoke');
  if (hubSpoke?.terminal) {
    hubSpoke.terminal = await require('./archivedClusters').applyToRun(projectId, hubSpoke.terminal);
  }

  const setup = byModule.get('ai_visibility_lite_setup');
  if (!byModule.has('ai_visibility_lite') && setup && !setup.inFlight) {
    const failed = aiVisibilitySetupFailure(setup.terminal);
    if (failed) byModule.set('ai_visibility_lite', { terminal: failed, inFlight: null });
  }

  // A failed measurement over a project with no questions failed for that
  // reason, whatever the worker wrote: SoundHound's five runs read "Worker
  // stopped responding" while setup had written none (AV-14).
  const aiv = byModule.get('ai_visibility_lite');
  if (aiv?.terminal?.status === 'failed' && !aiv.terminal.setupFailed && !aiv.inFlight) {
    aiv.terminal = await withNoQuestions(projectId, aiv.terminal);
  }
  return byModule;
}

const NO_QUESTIONS_LINE = 'No questions written — redo setup';

/** A failed AI Visibility run marked `noQuestions` when the project has no active question. */
async function withNoQuestions(projectId, terminal) {
  let row;
  try {
    row = await db.maybeOne(
      `select count(*)::int as n from aiv_lite_prompts where project_id = $1 and active`, [projectId]);
  } catch (error) {
    if (!isMissingTable(error)) console.error('[moduleEvidence.withNoQuestions]', String(error.message).split('\n')[0]);
    return terminal;
  }
  if (!row || Number(row.n) !== 0) return terminal;
  return {
    ...terminal,
    noQuestions: true,
    error: `${NO_QUESTIONS_LINE}. Setup finished without writing any questions, so there was nothing to ask `
      + 'the AI engines. Regenerate the questions, or add them yourself, on Setup & runs.',
  };
}

/** Run history for one module of one project, newest first. */
async function listRuns(projectId, moduleKey, { limit = 25 } = {}) {
  if (!db.isDatabaseConfigured()) return [];
  assertModuleKey(moduleKey);

  try {
    const rows = await db.rows(
      `select * from project_module_runs
        where project_id = $1 and module_key = $2
        order by created_at desc
        limit $3`,
      [projectId, moduleKey, Math.min(Number(limit) || 25, 100)]
    );
    // Agent Readiness and SEO & GEO scores stored under older rules, re-scored on read.
    if (moduleKey === 'agent_readiness') return await rescoreAgentRuns(rows);
    return moduleKey === 'seo_geo' ? await rescoreSeoGeoRuns(rows) : rows;
  } catch (error) {
    fail('listRuns', error);
  }
}

async function getRun(projectId, runId) {
  if (!db.isDatabaseConfigured()) return null;
  try {
    // Scoped by project, not just by id: there is no RLS to fall back on.
    const row = await db.maybeOne(
      `select * from project_module_runs where project_id = $1 and id = $2`,
      [projectId, runId]
    );
    if (row?.module_key === 'seo_geo') return (await rescoreSeoGeoRuns([row]))[0];
    return row?.module_key === 'agent_readiness' ? (await rescoreAgentRuns([row]))[0] : row;
  } catch (error) {
    fail('getRun', error);
  }
}

// ── How long a run is allowed to take ───────────────────────────────────────
//
// One global cutoff used to be fine: every module audited a single page and
// finished in under a minute, so anything open after 30 minutes was certainly
// dead. Making SEO & GEO, On-Page and Agent Readiness run across the crawl broke
// that premise without anyone revisiting the sweeper — at a measured ~130s per
// page, a healthy 10-page SEO & GEO run takes about 22 minutes, leaving eight
// minutes of headroom before the sweeper would kill a run that was still working.
// Raise the page budget to 20 and the sweeper reliably murders healthy runs and
// lets a second one start on top of them.
//
// So the allowance is derived from the work, per module, and each run records its
// own deadline at the moment it opens. Minutes per page, measured:
//
//   seo_geo          ~130s/page (200+ checks plus two Sonnet calls)
//   agent_readiness  well-known probes per page plus one Sonnet brief
//
// Rounded up generously: the cost of being too lenient is a dead row sitting
// 'running' for an extra hour, and the cost of being too strict is destroying
// work in progress and lying about it. Those are not symmetric.
const MINUTES_PER_PAGE = { seo_geo: 3, agent_readiness: 2 };

// Site-level modules do a fixed amount of work regardless of page count.
//
// ai_visibility is the outlier at 45 minutes, and it is not padding. Measured
// live: a single ChatGPT capture through DataForSEO's LLM Scraper took between
// 24 and 112 seconds, and a default run is 20 prompts across two surfaces. At
// the slow end that is well over half an hour of legitimate work, and the
// sweeper killing it would destroy captures already paid for and then report
// the client as unmeasured — the exact failure this module is built to avoid.
const FLAT_MINUTES = {
  // hub_spoke was 5. It now reads the site's sitemaps and walks its
  // informational listings, spends up to three minutes choosing pages
  // (SELECTION_AI_BUDGET_MS in contentArchitect/config.js), and fetches up to
  // DISCOVERY_MAX_FETCH of them before naming and relevance even start.
  // 20, not 15: measured 12 minutes on one SaaS site with no crawl delay, and
  // a site's Crawl-delay is now honoured, within DISCOVERY_LISTING_BUDGET_MS
  // (3 min) for listings and DISCOVERY_FETCH_BUDGET_MS (8 min) for page reads.
  hub_spoke: 20, competitor: 15, ai_visibility: 45, ai_visibility_prompts: 10,
  // The API module is the fast one, and that is its whole reason for existing.
  // 20 prompts x 3 providers, three providers answering in parallel per prompt,
  // a few seconds each: a full run lands around 3-5 minutes. 12 leaves room for
  // a provider having a slow day without being so loose that a genuinely hung
  // run sits at 'running' for half an hour.
  ai_visibility_lite: 12,
  // Reading the site and writing ten questions: a handful of page fetches and
  // two model calls.
  ai_visibility_lite_setup: 5,
};

// Queueing, cold starts, and a slow origin having a bad day.
const GRACE_MINUTES = 10;

// Used only for legacy rows that recorded no deadline of their own.
const FALLBACK_PAGE_BUDGET = 10;

/**
 * How long this module may take, in minutes, for a given page budget.
 *
 * Exported because the number has to be the same in three places: written onto
 * the run at start, used by the sweeper for rows that predate that, and asserted
 * in tests.
 */
function allowanceMinutes(moduleKey, { pageBudget = FALLBACK_PAGE_BUDGET } = {}) {
  const perPage = MINUTES_PER_PAGE[moduleKey];
  if (perPage) {
    const pages = Number.isFinite(Number(pageBudget)) && Number(pageBudget) > 0
      ? Number(pageBudget)
      : FALLBACK_PAGE_BUDGET;
    return Math.ceil(perPage * pages) + GRACE_MINUTES;
  }
  return (FLAT_MINUTES[moduleKey] || 30) + GRACE_MINUTES;
}

/**
 * Fails rows left 'running' past their own deadline — a server restart mid-run,
 * or a module that died without closing its row. Without this a crashed run sits
 * at 'running' forever and the card never returns to a truthful state.
 *
 * Each row is judged against the deadline it recorded when it opened, so a
 * 10-page audit and a 5-second one are not held to the same clock. Rows written
 * before deadlines existed fall back to their module's derived allowance.
 *
 * Deliberately reads and then decides in JS rather than filtering in SQL: the
 * number of open rows is tiny, and a per-row judgement is far easier to get right
 * than a jsonb comparison in a bulk update.
 */
async function sweepStaleRuns({ olderThanMinutes = null } = {}) {
  if (!db.isDatabaseConfigured()) return 0;

  let open;
  try {
    open = await db.rows(
      `select id, module_key, started_at, created_at, payload
         from project_module_runs
        where status = 'running'`
    );
  } catch (error) {
    console.error('[moduleEvidence.sweepStaleRuns]', error.message);
    return 0;
  }

  const now = Date.now();
  const overdue = [];

  for (const row of open) {
    const startedAt = Date.parse(row.started_at || row.created_at);
    if (!Number.isFinite(startedAt)) continue;   // no start time is not evidence of death

    const recorded = Date.parse(row.payload?.deadlineAt || '');

    // `Number(null)` is 0 and `Number.isFinite(0)` is true, so an unset override
    // read as an allowance of ZERO minutes and every open run was swept the
    // instant this ran — which is why a card said "failed after 5 minutes, past
    // this module's 40-minute allowance", a sentence that contradicts itself.
    //
    // Third time this exact coercion has bitten in this codebase. Written out
    // longhand rather than as a ternary chain, because the clever version is what
    // hid it.
    const hasOverride = olderThanMinutes !== null
      && olderThanMinutes !== undefined
      && Number.isFinite(Number(olderThanMinutes));

    // The allowance this row was actually given, for the message below.
    const rowAllowance = Number(row.payload?.allowanceMinutes)
      || allowanceMinutes(row.module_key);

    let deadline;
    let allowanceUsed;
    if (hasOverride) {
      allowanceUsed = Number(olderThanMinutes);
      deadline = startedAt + allowanceUsed * 60_000;
    } else if (Number.isFinite(recorded)) {
      // The deadline the run recorded when it opened.
      allowanceUsed = rowAllowance;
      deadline = recorded;
    } else {
      // A row written before deadlines existed.
      allowanceUsed = allowanceMinutes(row.module_key);
      deadline = startedAt + allowanceUsed * 60_000;
    }

    if (now <= deadline) continue;

    const minutes = Math.round((now - startedAt) / 60_000);
    overdue.push({
      id: row.id,
      moduleKey: row.module_key,
      minutes,
      allowanceUsed,
      // A forced sweep must not report itself as "the allowance was 0 minutes".
      // The run was given a real allowance; an operator chose to close it early,
      // and the message has to say which of those happened.
      forced: hasOverride,
      rowAllowance,
    });
  }

  if (!overdue.length) return 0;

  let closed = 0;
  for (const row of overdue) {
    // ── Salvage before failing ──────────────────────────────────────────────
    //
    // A per-page run that audited seven pages and then had its process killed is
    // not a failed run. It is a partial one, and marking it failed throws away
    // seven completed page reports that cost several minutes each to produce and
    // are still perfectly valid.
    //
    // Measured on this project: a restart mid-audit stranded 2, 2 and 3 completed
    // page audits under three parent runs that were all about to be marked
    // failed. Nothing was wrong with any of those seven reports.
    //
    // So: close it with what it actually got, and say plainly that it was
    // interrupted and how much of the intended work it covered. A partial result
    // labelled partial is useful; the same result labelled failed is discarded.
    const salvaged = await salvageInterruptedRun(row);
    if (salvaged) { closed += 1; continue; }

    // Says what was expected as well as what happened, so the next person does
    // not have to guess whether the cutoff was the problem.
    const message = row.forced
      ? `Closed by hand after ${row.minutes} minutes, before its `
        + `${row.rowAllowance}-minute allowance expired. No result had been recorded.`
      : `No result recorded after ${row.minutes} minutes, past the `
        + `${row.allowanceUsed}-minute allowance this run was given — the process running `
        + 'it stopped. A deploy or server restart mid-run is the usual cause.';
    try {
      // eslint-disable-next-line no-await-in-loop
      await db.query(
        `update project_module_runs
            set status = 'failed', error = $1, finished_at = $2
          where id = $3 and status = 'running'`,   // do not stomp a run that finished just now
        [message, new Date().toISOString(), row.id]
      );
    } catch (error) {
      console.error('[moduleEvidence.sweepStaleRuns]', error.message);
      continue;
    }
    closed += 1;
  }
  return closed;
}

/**
 * Close an interrupted per-page run with the pages it completed.
 *
 * @returns {Promise<boolean>} true when the run was salvaged, false when there
 *   was nothing to salvage and it should be failed instead.
 */
async function salvageInterruptedRun(row) {
  if (!PAGE_MODULE_KEYS.includes(row.moduleKey)) return false;

  const pageRuns = await pageRunsForRun(row.id).catch(() => []);
  const usable = pageRuns.filter((p) => p.status === 'completed');
  if (!usable.length) return false;   // nothing was finished; this really failed

  // pageRunsForRun deliberately omits findings, and the rollup needs them.
  let withFindings;
  try {
    withFindings = await db.rows(
      `select id, url, status, score, band, counts, findings
         from project_module_page_runs
        where run_id = $1 and status = 'completed'`,
      [row.id]
    );
  } catch (error) {
    console.error('[moduleEvidence.salvageInterruptedRun]', error.message);
    return false;
  }

  const rollup = aggregatePages(withFindings);
  const abandoned = pageRuns.filter((p) => p.status === 'running').length;

  const salvage = {
    // Completed, not failed: the pages it has are real measurements.
    status: 'completed',
    score: rollup.mean,
    score_max: 100,
    score_basis: rollup.mean === null
      ? null
      : rollupBasis(rollup, `the ${row.moduleKey} audit, from a run that was interrupted before it finished`),
    band: rollupBand(rollup),
    counts: rollup.counts,
    findings: rollup.findings,
      payload: {
      codeVersion: codeVersion.codeVersion(),
      pagesAudited: rollup.totalPages,
      pagesScored: rollup.scoredPages,
      interrupted: true,
      pagesAbandonedMidAudit: abandoned,
      // One line, for a dashboard card. The full explanation below is for the
      // module's own page, where there is room for it. A caveat that takes six
      // lines on a card pushes the actual findings off the bottom and shouts
      // louder than the result it is qualifying.
      cardNote: `${rollup.totalPages} page(s) audited before the run was interrupted. `
        + 'Re-run for full coverage.',
      note: `This run was interrupted after ${row.minutes} minutes`
        + (row.forced
          ? ' and closed by hand.'
          : ' — the process running it stopped, usually a deploy or server restart.')
        + ` The ${rollup.totalPages} page(s) it had `
        + 'already finished are kept and are shown here; the rest of the site was not audited'
        + (abandoned ? `, and ${abandoned} page(s) were mid-audit when it stopped` : '')
        + '. Re-run it for full coverage.',
    },
    finished_at: new Date().toISOString(),
  };

  try {
    const cols = Object.keys(salvage);
    const jsonCols = new Set(['counts', 'findings', 'payload']);
    const params = cols.map((c) => (jsonCols.has(c) ? db.json(salvage[c]) : salvage[c]));
    params.push(row.id);
    await db.query(
      `update project_module_runs
          set ${cols.map((c, i) => `"${c}" = $${i + 1}`).join(', ')}
        where id = $${params.length} and status = 'running'`,
      params
    );
  } catch (error) {
    console.error('[moduleEvidence.salvageInterruptedRun]', error.message);
    return false;
  }

  console.log(
    `[moduleEvidence] salvaged ${row.moduleKey} run ${row.id}: kept `
    + `${rollup.totalPages} completed page audit(s) instead of discarding them.`,
  );
  return true;
}

// ── Per-page runs (migration 0014) ──────────────────────────────────────────
//
// SEO & GEO, On-Page and Agent Readiness audit one page at a time, so a project
// run has a child row per page holding that page's own report. The parent's
// score is the mean of theirs.

const PAGE_MODULE_KEYS = ['seo_geo', 'agent_readiness'];

/** Opens a page row before that page is audited. */
async function startPageRun({
  access, runId, moduleKey, url, ordinal = null, source = 'crawl', pageId = null,
}) {
  if (!db.isDatabaseConfigured()) throw notConfigured();
  if (!PAGE_MODULE_KEYS.includes(moduleKey)) {
    throw Object.assign(
      new Error(`${moduleKey} is site-level and has no per-page reports.`),
      { status: 400 },
    );
  }

  try {
    return await db.insertOne('project_module_page_runs', {
      run_id: runId,
      project_id: access.project.id,
      module_key: moduleKey,
      url,
      ordinal,
      source,
      // The project_pages row this audit is about, where the inventory knows it.
      // Nullable: before migration 0015, and for a URL the crawl has not seen,
      // there is nothing to point at — and matching on the URL string later is
      // exactly the fragility project_pages exists to remove, so it is not
      // guessed at here.
      page_id: pageId,
      status: 'running',
    }, { returning: 'id' });
  } catch (error) {
    fail('startPageRun', error);
  }
}

/** Closes a page row with that page's own result. */
async function completePageRun({
  pageRunId, status = 'completed', score = null, scoreMax = 100, band = null,
  findings = [], payload = null, error: pageError = null,
}) {
  if (!db.isDatabaseConfigured()) throw notConfigured();

  const normalized = (Array.isArray(findings) ? findings : []).map(normalizeFinding);
  const { payload: trimmed, truncated } = trimPayload(stamped(payload));
  const hasScore = score !== null && score !== undefined && Number.isFinite(Number(score));

  try {
    const rows = await db.updateWhere('project_module_page_runs', {
      status,
      score: hasScore ? Number(score) : null,
      score_max: hasScore ? Number(scoreMax) : null,
      band,
      counts: countsFor(normalized),
      findings: normalized,
      payload: trimmed,
      payload_truncated: truncated,
      error: pageError ? String(pageError).slice(0, 2000) : null,
      finished_at: new Date().toISOString(),
    }, { id: pageRunId }, { returning: 'id, url, status, score, score_max, band, counts, findings' });
    if (rows.length !== 1) throw new Error(`expected exactly one row, got ${rows.length}`);
    return rows[0];
  } catch (error) {
    fail('completePageRun', error);
  }
}

/** True when the error is "that table does not exist yet". */
function isMissingTable(error) {
  return error?.code === '42P01'
    || error?.code === '42703'
    || /does not exist/i.test(error?.message || '');
}

// Logged once rather than per request, so a missing migration is visible in the
// log without burying everything else in it.
let warnedMissingPageRuns = false;

/**
 * Every page of one run, without the reports.
 *
 * Deliberately excludes `payload`: fifty SEO & GEO reports is several megabytes,
 * and this feeds a list of pages to choose from.
 *
 * A missing table returns no pages rather than throwing. Between this code
 * shipping and migration 0014 being applied, throwing here would take down the
 * whole module-detail endpoint — so every module page would show an error
 * instead of the stored report it already has. No pages is also the truth: there
 * are none.
 */
async function pageRunsForRun(runId, { withFindings = false } = {}) {
  if (!db.isDatabaseConfigured()) return [];
  try {
    // Findings only when asked: refreshRunAggregate merges them into the
    // parent, and a page picker does not need them.
    const rows = await db.rows(
      `select id, url, ordinal, source, status, score, score_max, band, counts,
              ${withFindings ? 'findings, ' : ''}error, finished_at, payload_truncated, module_key
         from project_module_page_runs
        where run_id = $1
        order by ordinal asc`,
      [runId]
    );
    // Agent Readiness pages are scored with the current formula, SEO & GEO
    // pages with today's detector and scoring.
    return await rescoreSeoGeoPages(await rescoreAgentPages(rows));
  } catch (error) {
    if (isMissingTable(error)) {
      if (!warnedMissingPageRuns) {
        warnedMissingPageRuns = true;
        console.warn(
          '[moduleEvidence] project_module_page_runs is missing — apply migration '
          + '0014_module_page_runs.sql. Per-page reports are unavailable until then.',
        );
      }
      return [];
    }
    fail('pageRunsForRun', error);
  }
}

/**
 * How far an in-flight per-page run has got.
 *
 * Counted from the child rows rather than guessed from elapsed time, so the card
 * reports work that actually completed. No total: while the crawl is still
 * discovering pages the denominator genuinely moves, and inventing one would be
 * the same mistake as inventing a score.
 */
async function pageRunProgress(runId) {
  const empty = { done: 0, failed: 0, running: 0, scored: 0, mean: null };
  if (!db.isDatabaseConfigured()) return empty;
  let rows;
  try {
    rows = await db.rows(
      `select status, score from project_module_page_runs where run_id = $1`, [runId]);
  } catch (error) {
    if (isMissingTable(error)) return empty;
    console.error('[moduleEvidence.pageRunProgress]', error.message);
    return empty;
  }
  const completed = rows.filter((r) => r.status === 'completed');

  // The same null rule the finished rollup uses. Number(null) is 0 and
  // Number.isFinite(0) is true, so a page with no score would be averaged in as a
  // zero and drag a live average down — On-Page has no rubric at all, so EVERY
  // one of its pages is null and the mean must come out null rather than 0.
  const isScored = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
  const scored = completed.filter((r) => isScored(r.score));

  return {
    done: completed.length,
    failed: rows.filter((r) => r.status === 'failed').length,
    running: rows.filter((r) => r.status === 'running').length,
    scored: scored.length,
    // A running average over the pages finished so far. It moves as the run goes,
    // which is the point: a score that only appears at the end tells you nothing
    // for the twenty-eight minutes before that.
    mean: scored.length
      ? Math.round(scored.reduce((sum, r) => sum + Number(r.score), 0) / scored.length)
      : null,
  };
}

/**
 * Which crawl an in-flight run is following, if any.
 *
 * Recorded in the payload by startRun. Read on its own because the dashboard's
 * main query deliberately does not pull payloads — six 400KB blobs to draw six
 * cards — and only a run that is actually in flight needs this.
 */
async function followedCrawlRunId(runId) {
  if (!db.isDatabaseConfigured()) return null;
  try {
    const data = await db.maybeOne(
      `select payload from project_module_runs where id = $1`, [runId]);
    return data?.payload?.followingCrawlRunId || null;
  } catch (error) {
    console.error('[moduleEvidence.followedCrawlRunId]', error.message);
    return null;
  }
}

/** One page's stored report. Scoped by project — there is no RLS behind this. */
async function getPageRun(projectId, pageRunId) {
  if (!db.isDatabaseConfigured()) return null;
  try {
    // An Agent Readiness or SEO & GEO report is scored with today's rules on read.
    return rescoreSeoGeoPageRow(rescoreAgentPageRow(await db.maybeOne(
      `select * from project_module_page_runs where project_id = $1 and id = $2`,
      [projectId, pageRunId]
    )));
  } catch (error) {
    fail('getPageRun', error);
  }
}

/**
 * Rolls a run's pages up into the parent's numbers.
 *
 * The mean covers only the pages that actually scored. A page that failed, or
 * that belongs to a module with no rubric, is absent from the average rather
 * than counted as zero — one unreachable page must not drag a site's score down
 * as though it had scored badly (§16.11).
 *
 * Findings are merged by rule so the parent says "12 pages are missing a meta
 * description" instead of listing the same rule twelve times; `pages` on each
 * one records which URLs it applied to.
 */
function aggregatePages(pageRuns) {
  // Number(null) is 0 and Number.isFinite(0) is true, so a null score would be
  // counted as a zero and drag the mean down — 90 and 70 with one unscored page
  // averaged to 53 instead of 80. The null check has to come first.
  const isScored = (value) => value !== null && value !== undefined && Number.isFinite(Number(value));
  const scored = pageRuns.filter((p) => isScored(p.score));
  const mean = scored.length
    ? Math.round(scored.reduce((sum, p) => sum + Number(p.score), 0) / scored.length)
    : null;

  const counts = { error: 0, warning: 0, notice: 0, info: 0 };
  const byRule = new Map();

  for (const page of pageRuns) {
    for (const [severity, n] of Object.entries(page.counts || {})) {
      if (counts[severity] !== undefined) counts[severity] += Number(n) || 0;
    }
    for (const finding of (Array.isArray(page.findings) ? page.findings : [])) {
      const key = finding.ruleId;
      const existing = byRule.get(key);
      if (existing) {
        existing.count += Number(finding.count) || 1;
        existing.pages.push(page.url);
      } else {
        byRule.set(key, {
          ...finding,
          count: Number(finding.count) || 1,
          pages: [page.url],
        });
      }
    }
  }

  const findings = [...byRule.values()]
    .map((f) => ({
      ...f,
      // How many pages the rule applies to, which is the number a site-level
      // reader wants — the per-page detail is a click away.
      pageCount: f.pages.length,
      pages: f.pages.slice(0, 25),
    }))
    // Severity first, then how much of the site it affects. Without this the
    // list is in Map insertion order — whatever the first page audited happened
    // to report first — and the card, which shows the top four, would lead with
    // notices while errors sat further down.
    .sort((a, b) => {
      const ra = SEVERITIES.indexOf(normalizeSeverity(a.severity));
      const rb = SEVERITIES.indexOf(normalizeSeverity(b.severity));
      if (ra !== rb) return ra - rb;
      if (a.pageCount !== b.pageCount) return b.pageCount - a.pageCount;
      return (b.count || 0) - (a.count || 0);
    });

  return {
    mean,
    scoredPages: scored.length,
    totalPages: pageRuns.length,
    failedPages: pageRuns.filter((p) => p.status === 'failed').length,
    counts,
    findings,
  };
}

/**
 * A per-page run's coverage line. "4 of 5 pages scored" when a page went
 * unscored (an error page, a blocked request), so the card cannot say "5 pages
 * audited" over a mean of 4 (UX-205).
 */
function rollupBand({ scoredPages = 0, totalPages = 0 } = {}) {
  if (totalPages && scoredPages !== totalPages) {
    return `${scoredPages} of ${totalPages} page${totalPages === 1 ? '' : 's'} scored`;
  }
  return `${totalPages} page${totalPages === 1 ? '' : 's'} audited`;
}

/** "Mean of 4 page score(s) from <basis>; 1 page not scored (…)". */
function rollupBasis({ scoredPages = 0, totalPages = 0 } = {}, basis = null) {
  const unscored = Math.max(0, totalPages - scoredPages);
  return `Mean of ${scoredPages} page score(s)`
    + (basis ? ` from ${basis}` : '')
    + (unscored
      ? `; ${unscored} page${unscored === 1 ? '' : 's'} not scored (an error page, a refused request or a failed audit)`
      : '');
}

/** The methodology part of a stored rollupBasis sentence, without its page counts. */
function basisTail(stored) {
  const m = String(stored || '').match(/^Mean of \d+ page score\(s\)(?: from ([\s\S]*?))?(?:; \d+ pages? not scored[\s\S]*)?$/);
  return m ? (m[1] || null) : null;
}

const pageNumber = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

/** The page list a per-page run carries in its payload, summed: counts and coverage. */
function rollupFromPayloadPages(pages) {
  if (!Array.isArray(pages) || !pages.length) return null;
  const out = { total: pages.length, scored: 0, error: 0, warning: 0, notice: 0, info: 0 };
  for (const p of pages) {
    if (p && p.score !== null && p.score !== undefined && Number.isFinite(Number(p.score))) out.scored += 1;
    for (const s of SEVERITIES) out[s] += pageNumber(p?.counts?.[s]);
  }
  return out;
}

/**
 * Brings a stored per-page run row in line with its own pages, at read time.
 *
 * Runs closed by older code carry what the pages contradict: all-zero counts
 * over pages with 25 errors (an "Analyze another page" refresh that read the
 * pages without their findings), and "Mean of 5" over a mean of 4 (a basis kept
 * from before error pages went unscored). Fixing them here shows existing runs
 * correctly without a backfill; new runs are written right in the first place.
 *
 * `rollup` is the page summary (latestByModule projects it in SQL); without it,
 * the row's own payload.pages is summed. Returns a new row, or the same one.
 */
function reconcilePageRun(row, rollup = null) {
  if (!row || !PAGE_MODULE_KEYS.includes(row.module_key)) return row;
  const r = rollup || rollupFromPayloadPages(row.payload?.pages);
  if (!r || !pageNumber(r.total)) return row;
  const out = { ...row };
  const total = pageNumber(r.total);
  const scored = pageNumber(r.scored);

  const counts = row.counts || {};
  const parentSum = pageNumber(counts.error) + pageNumber(counts.warning) + pageNumber(counts.notice);
  const pageSum = pageNumber(r.error) + pageNumber(r.warning) + pageNumber(r.notice);
  if (!parentSum && pageSum) {
    out.counts = {
      error: pageNumber(r.error), warning: pageNumber(r.warning),
      notice: pageNumber(r.notice), info: pageNumber(r.info),
    };
  }
  // Only the generated coverage line is rewritten; "Homepage audited" and any
  // other wording a runner chose is left alone.
  if (typeof row.band === 'string' && /^\d+ (?:of \d+ )?pages? (?:audited|scored)$/.test(row.band.trim())) {
    out.band = rollupBand({ scoredPages: scored, totalPages: total });
  }
  if (row.score_basis && /^Mean of \d+ page score\(s\)/.test(row.score_basis)) {
    out.score_basis = rollupBasis({ scoredPages: scored, totalPages: total }, basisTail(row.score_basis));
  }
  return out;
}

// ── Agent Readiness: stored scores re-scored on read ────────────────────────
//
// The overall Agent Readiness score changed formula (now v5: 70 points for core
// access, 20 for the other checks a site can do today, 10 for emerging
// standards — checks/agentReadinessScore.js).
// Runs stored before that kept the old score, but every page's report keeps its
// checks, so the score is worked out again when it is read instead of paying to
// re-run the audit: each page from its stored checks, then the run's mean. A
// page whose report lacks the checks (truncated, refused) keeps its stored score.

// The checks of a stored page report, projected small: the dashboard reads
// these for every page of a run and has no use for the rest of the payload.
// `tech` rides along for the robots and aibots/webmcp checks only: it is what
// says a check ran under a retired rule or that robots.txt was refused
// (agentScore.storedChecksScore). `current` is a report written under v5.
const agentChecksSql = (col) => `case when jsonb_typeof(${col}->'native'->'checks') = 'array' then jsonb_build_object(
    'blocked', ${col}->'native'->'blocked',
    'current', coalesce((${col}->'native'->'site'->'scoring') ? 'corePoints', false),
    'checks', (select jsonb_agg(jsonb_build_object('id', c->'id', 'status', c->'status',
                 'effort', c->'effort', 'olderRule', c->'olderRule',
                 'tech', case when c->>'id' in ('robots', 'aibots', 'webmcp') then c->'tech' end))
                 from jsonb_array_elements(${col}->'native'->'checks') c),
    'onPageChecks', case when jsonb_typeof(${col}->'native'->'onPageChecks') = 'array' then (
                 select jsonb_agg(jsonb_build_object('id', c->'id', 'status', c->'status', 'effort', c->'effort',
                   'score', c->'score', 'maxScore', c->'maxScore'))
                   from jsonb_array_elements(${col}->'native'->'onPageChecks') c) end
  ) end`;

const LEVEL_BAND = /^Level \d\b/;
const isScoredValue = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));

const AGENT_BLOCKED_BAND = 'Blocked — not measured';

/**
 * One page's score under the current formula, from its stored checks
 * ({ blocked, checks, onPageChecks, current }). An unscored page stays
 * unscored; a page without the checks keeps its stored score
 * (`rescored: false`). A check under a retired rule is left out, and a page
 * whose robots.txt was refused is not scored (`blocked: true`, AR-3).
 */
function agentPageScore(stored, storedChecks) {
  if (!isScoredValue(stored)) return { score: stored ?? null, rescored: false };
  const c = storedChecks;
  if (!c || c.blocked || !Array.isArray(c.checks) || !c.checks.length) {
    return { score: Number(stored), rescored: false };
  }
  const r = agentScore.storedChecksScore({
    checks: c.checks, onPageChecks: c.onPageChecks, current: Boolean(c.current),
  });
  if (r.blocked) return { score: null, rescored: true, blocked: true };
  return r.score === null ? { score: Number(stored), rescored: false } : { score: r.score, rescored: true };
}

/** A stored page payload ({ native, site, cats }) with its report re-scored. */
function rescoreAgentPayload(payload) {
  if (!payload || typeof payload !== 'object' || !payload.native) return payload;
  const native = agentScore.rescoreStoredReport(payload.native);
  if (native === payload.native) return payload;
  return {
    ...payload,
    native,
    ...(payload.site ? { site: native.site } : {}),
    // Refused on read: the shape a refused audit is stored in.
    ...(native.blocked && !payload.native.blocked ? { cats: [], blocked: native.blocked } : {}),
  };
}

/** A band that is a readiness level follows the score; any other wording is kept. */
function agentBand(band, score) {
  return typeof band === 'string' && LEVEL_BAND.test(band) && isScoredValue(score)
    ? agentScore.levelFromScore(Number(score)) : band;
}

/** An Agent Readiness page row ({ score, band, payload? }) re-scored, on read. */
function rescoreAgentPageRow(row, storedChecks = undefined) {
  if (!row || row.module_key !== 'agent_readiness') return row;
  const out = { ...row };
  let blocked = false;
  if (row.payload?.native) {
    out.payload = rescoreAgentPayload(row.payload);
    if (isScoredValue(row.score) && isScoredValue(out.payload.native?.site?.score)) {
      out.score = Number(out.payload.native.site.score);
    }
    blocked = isScoredValue(row.score) && Boolean(out.payload.native?.blocked) && !row.payload.native.blocked;
  } else if (storedChecks !== undefined) {
    const r = agentPageScore(row.score, storedChecks);
    out.score = r.score;
    blocked = Boolean(r.blocked);
  }
  if (blocked) {
    // The same shape auditPageAgentReadiness gives a refused page.
    out.score = null;
    out.score_max = null;
    out.band = AGENT_BLOCKED_BAND;
    if ('error' in row || row.payload?.native) {
      out.error = 'The site refused the audit’s request for robots.txt when this page was audited. Not scored.';
    }
    return out;
  }
  out.band = agentBand(row.band, out.score);
  return out;
}

/**
 * Agent Readiness page rows ({ id, module_key, score, band }) with their scores
 * worked out from their stored checks, read in one small query. On a failed
 * read the rows are shown as stored.
 */
async function rescoreAgentPages(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const ids = list.filter((r) => r?.module_key === 'agent_readiness' && isScoredValue(r.score)).map((r) => r.id);
  if (!ids.length) return list;
  let stored;
  try {
    stored = await db.rows(
      `select id, ${agentChecksSql('payload')} as "storedChecks"
         from project_module_page_runs where id = any($1)`,
      [ids],
    );
  } catch (error) {
    console.error('[moduleEvidence.rescoreAgentPages]', String(error.message).split('\n')[0]);
    return list;
  }
  const byId = new Map((stored || []).map((r) => [r.id, r.storedChecks ?? null]));
  return list.map((r) => (byId.has(r.id) ? rescoreAgentPageRow(r, byId.get(r.id)) : r));
}

/** True for an Agent Readiness run whose stored score predates the current formula. */
function needsAgentRescore(row) {
  return Boolean(row) && row.module_key === 'agent_readiness' && isScoredValue(row.score)
    && !String(row.score_basis || '').includes(agentScore.SCORE_BASIS_MARK);
}

/**
 * Agent Readiness run rows with their scores worked out under the current
 * formula: each page from its stored checks, then the mean (aggregatePages, the
 * rollup a new run writes). The basis becomes the current one only when every
 * scored page could be re-scored, so the dashboard's change indicator still
 * says "scoring method updated" for a run it could not fully re-score. Rows of
 * other modules, and current ones, are returned as they are; on a read
 * failure every row is.
 */
async function rescoreAgentRuns(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const stale = list.filter(needsAgentRescore);
  if (!stale.length || !db.isDatabaseConfigured()) return list;
  const ids = stale.map((r) => r.id).filter(Boolean);
  if (!ids.length) return list;

  let pageRows = [];
  let parentRows = [];
  try {
    pageRows = await db.rows(
      `select run_id, id, status, score, ${agentChecksSql('payload')} as "storedChecks"
         from project_module_page_runs
        where run_id = any($1) and module_key = 'agent_readiness'`,
      [ids],
    );
    const withPages = new Set(pageRows.map((p) => p.run_id));
    const single = ids.filter((id) => !withPages.has(id));
    if (single.length) {
      parentRows = await db.rows(
        `select id, ${agentChecksSql('payload')} as "storedChecks"
           from project_module_runs where id = any($1)`,
        [single],
      );
    }
  } catch (error) {
    if (!isMissingTable(error)) console.error('[moduleEvidence.rescoreAgentRuns]', String(error.message).split('\n')[0]);
    return list;
  }

  return list.map((row) => {
    if (!needsAgentRescore(row)) return row;
    const pages = pageRows.filter((p) => p.run_id === row.id);

    if (pages.length) {
      let complete = true;
      const rescored = pages.map((p) => {
        const r = agentPageScore(p.score, p.storedChecks);
        if (isScoredValue(p.score) && !r.rescored) complete = false;
        return {
          id: p.id, status: p.status, score: r.score,
          ...(r.blocked ? { band: AGENT_BLOCKED_BAND, blocked: true } : {}),
        };
      });
      const rollup = aggregatePages(rescored);
      // Every page refused: nothing was measured, so the run has no score.
      if (rollup.mean === null) return rescored.some((p) => p.blocked) ? agentBlockedRun(row, rescored) : row;
      const out = { ...row, score: rollup.mean };
      // Re-weighted from the stored checks, which were not re-run (AR-8).
      if (complete) {
        out.score_basis = /^Mean of \d+ page score\(s\)/.test(String(row.score_basis || ''))
          ? rollupBasis(rollup, agentScore.RESCORED_BASIS) : agentScore.RESCORED_BASIS;
      }
      // A refused page leaves the mean and the coverage line counts it out.
      if (rescored.some((p) => p.blocked) && typeof row.band === 'string'
        && /^\d+ (?:of \d+ )?pages? (?:audited|scored)$/.test(row.band.trim())) {
        out.band = rollupBand(rollup);
      }
      if (Array.isArray(row.payload?.pages)) out.payload = withPageScores(row.payload, rescored);
      return out;
    }

    // A single-page run: the report is on the run row itself.
    const parent = parentRows.find((p) => p.id === row.id);
    const r = agentPageScore(row.score, parent?.storedChecks);
    if (!r.rescored) return row;
    if (r.blocked) return agentBlockedRun(row, []);
    return {
      ...row,
      score: r.score,
      score_basis: agentScore.RESCORED_BASIS,
      band: agentBand(row.band, r.score),
      ...(row.payload?.native ? { payload: rescoreAgentPayload(row.payload) } : {}),
    };
  });
}

/** A payload's page list with re-scored pages' scores and bands ({ id, score, band? }). */
function withPageScores(payload, rescored) {
  const byId = new Map(rescored.map((p) => [p.id, p]));
  return {
    ...payload,
    pages: payload.pages.map((p) => {
      const r = byId.get(p?.pageRunId);
      if (!r) return p;
      return { ...p, score: r.score, band: r.band || agentBand(p.band, r.score) };
    }),
  };
}

/**
 * A run where every scored page measured a refusal, on read: no score, the
 * card reads "Blocked — not measured" (`blocked`), as a refused run does now.
 */
function agentBlockedRun(row, rescored) {
  return {
    ...row,
    score: null,
    score_max: null,
    score_basis: null,
    band: AGENT_BLOCKED_BAND,
    blocked: true,
    // Its findings describe the refusal, not the site.
    counts: countsFor([]),
    findings: [],
    cardNote: 'The site refused the audit’s request for robots.txt, so nothing was measured. Re-run the audit.',
    ...(Array.isArray(row.payload?.pages) ? { payload: withPageScores(row.payload, rescored) } : {}),
    ...(row.payload?.native ? { payload: rescoreAgentPayload(row.payload) } : {}),
  };
}

// ── SEO & GEO: stored pages re-scored on read ───────────────────────────────
//
// Two fixes reached new runs only (93a0ea8): a bot wall ("Just a moment…",
// "Vercel Security Checkpoint") or an error page is left unscored, and the
// v2 scoring counts duplicate checks once. Stored runs kept both mistakes —
// 8x8's whole SEO & GEO score was a Vercel checkpoint page (45), a Cloudflare
// page scoring 15 held an Eventgroove site at 72 (SG-1). Every page keeps the
// facts and checks that decide both, so they are applied when the page is
// read, the way Agent Readiness is re-scored above: today's detector over the
// stored title, word count and status, then today's calculateScores over the
// stored checks (seoGeoChecks.rescoreStoredReport). A page without its checks
// keeps its stored score.

// The basis a re-scored run carries. It keeps "SEO & GEO audit v2", so a
// re-scored row is never re-scored again.
const SEO_GEO_V2_MARK = 'SEO & GEO audit v2';
const SEO_GEO_RESCORED_BASIS = 'the SEO & GEO audit v2 scoring (duplicate checks counted once), '
  + 're-applied to the checks stored with this run — the checks were not re-run, so a page audited '
  + 'before v2 keeps its v1 checks; bot-protection walls and error pages are left out';
const SEO_GEO_BLOCKED_BAND = 'Blocked — not measured';

// A stored page's facts, projected small: the challenge detector's inputs
// (status, A1 title, F1 word count) and what calculateScores reads of each check.
const seoGeoFactsSql = (col) => `case when jsonb_typeof(${col}->'native'->'findings'->'checks') = 'array' then jsonb_build_object(
    'status', ${col}->'native'->'findings'->'meta'->'http_status',
    'intent', ${col}->'native'->'findings'->'meta'->'page_intent',
    'blocked', ${col}->'blocked',
    'checks', (select jsonb_agg(jsonb_build_object('id', c->'id', 'status', c->'status',
                 'severity', c->'severity', 'category', c->'category',
                 'value', case when c->>'id' in ('A1', 'F1', 'T3') then c->'value' end,
                 'detail', case when c->>'id' = 'T3' then c->'detail' end))
                 from jsonb_array_elements(${col}->'native'->'findings'->'checks') c)
  ) end`;

/**
 * One stored page under today's rules, from its findings ({ checks, meta,
 * scores? }). Returns { score, band, blocked, unscored, reason, scores,
 * v1Checks, rescored }: a bot wall or an error page is unscored, anything
 * else is re-scored from its checks. An unscored page stays as it is.
 */
function seoGeoPageRescore(stored, findings) {
  const keep = { score: isScoredValue(stored) ? Number(stored) : (stored ?? null), rescored: false };
  if (!isScoredValue(stored) || !findings || !Array.isArray(findings.checks) || !findings.checks.length) return keep;
  const { challengeReason, pageFacts } = require('../../checks/challengePage');
  const facts = pageFacts(findings);
  const challenge = challengeReason(facts);
  const status = Number(facts.status);
  if (challenge || (Number.isFinite(status) && status >= 400)) {
    const refused = [403, 429, 503].includes(status);
    return {
      score: null,
      rescored: true,
      unscored: true,
      blocked: Boolean(challenge) || refused,
      // The bands auditPageSeoGeo gives such a page now (allPagesRefused reads them).
      band: challenge && !(status >= 400) ? SEO_GEO_BLOCKED_BAND : `HTTP ${status} — not scored`,
      reason: refused
        ? `${siteRefusedLine(status)} Not scored.`
        : challenge
          ? `${challenge} Not scored.`
          : `The page answered HTTP ${status}, so there was no content to audit; not scored.`,
    };
  }
  const re = require('../../checks/seoGeoChecks').rescoreStoredReport({
    ...findings, scores: { ...(findings.scores || {}), overall: Number(stored) },
  });
  if (!re) return keep;
  return { score: re.scores.overall, band: re.scores.band?.label || null, scores: re.scores, v1Checks: re.v1Checks, rescored: true };
}

/** The projected facts as the findings shape seoGeoPageRescore reads. */
function seoGeoFindingsOf(facts) {
  if (!facts || !Array.isArray(facts.checks)) return null;
  return { checks: facts.checks, meta: { http_status: facts.status ?? null, page_intent: facts.intent ?? null } };
}

/** A SEO & GEO page row ({ score, band, payload? }) under today's rules, on read. */
function rescoreSeoGeoPageRow(row, storedFacts = undefined) {
  if (!row || row.module_key !== 'seo_geo') return row;
  const findings = row.payload?.native?.findings
    ? row.payload.native.findings
    : seoGeoFindingsOf(storedFacts);
  const r = seoGeoPageRescore(row.score, findings);
  if (!r.rescored) return row;
  const out = { ...row, score: r.score };
  if (r.unscored) {
    out.score_max = null;
    out.band = r.band;
    out.counts = countsFor([]);
    out.findings = [];
    if ('error' in row || row.payload) out.error = r.reason;
    if (row.payload?.native) {
      // The shape auditPageSeoGeo stores for a page it could not read.
      out.payload = {
        ...row.payload,
        native: { findings: { ...row.payload.native.findings, checks: [] }, ai: null },
        blocked: r.blocked ? r.reason : null,
        unreadable: { httpStatus: Number(findings?.meta?.http_status) || null, reason: r.reason },
        aiAnalysisPresent: false,
        scores: {},
        bandBlurb: null,
      };
    }
    return out;
  }
  if (r.band) out.band = r.band;
  out.v1Checks = r.v1Checks;
  if (row.payload?.native?.findings) {
    out.payload = {
      ...row.payload,
      native: { ...row.payload.native, findings: { ...row.payload.native.findings, scores: r.scores } },
      scores: r.scores,
      bandBlurb: r.scores.band?.blurb || row.payload.bandBlurb || null,
    };
  }
  return out;
}

/** SEO & GEO page rows without payloads, re-scored from one small projection query. */
async function rescoreSeoGeoPages(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const ids = list.filter((r) => r?.module_key === 'seo_geo' && isScoredValue(r.score)).map((r) => r.id);
  if (!ids.length) return list;
  let stored;
  try {
    stored = await db.rows(
      `select id, ${seoGeoFactsSql('payload')} as "storedFacts"
         from project_module_page_runs where id = any($1)`,
      [ids],
    );
  } catch (error) {
    console.error('[moduleEvidence.rescoreSeoGeoPages]', String(error.message).split('\n')[0]);
    return list;
  }
  const byId = new Map((stored || []).map((r) => [r.id, r.storedFacts ?? null]));
  return list.map((r) => (byId.has(r.id) ? rescoreSeoGeoPageRow(r, byId.get(r.id)) : r));
}

/** True for a SEO & GEO run scored before the v2 scoring and challenge detector. */
function needsSeoGeoRescore(row) {
  return Boolean(row) && row.module_key === 'seo_geo' && isScoredValue(row.score)
    && !String(row.score_basis || '').includes(SEO_GEO_V2_MARK);
}

/**
 * SEO & GEO run rows scored under today's rules, on read: each page as
 * seoGeoPageRescore decides, then the run's mean, coverage line and counts
 * over the pages still scored. A run whose every page was a wall or a refusal
 * has no score and is `blocked`. Rows already on v2 and rows of other modules
 * are returned as they are; on a read failure every row is.
 */
async function rescoreSeoGeoRuns(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const stale = list.filter(needsSeoGeoRescore);
  if (!stale.length || !db.isDatabaseConfigured()) return list;
  const ids = stale.map((r) => r.id).filter(Boolean);
  if (!ids.length) return list;

  let pageRows = [];
  let parentRows = [];
  try {
    pageRows = await db.rows(
      `select run_id, id, url, status, score, band, counts, findings,
              ${seoGeoFactsSql('payload')} as "storedFacts"
         from project_module_page_runs
        where run_id = any($1) and module_key = 'seo_geo'
        order by ordinal asc`,
      [ids],
    );
    const withPages = new Set(pageRows.map((p) => p.run_id));
    const single = ids.filter((id) => !withPages.has(id));
    if (single.length) {
      parentRows = await db.rows(
        `select id, ${seoGeoFactsSql('payload')} as "storedFacts"
           from project_module_runs where id = any($1)`,
        [single],
      );
    }
  } catch (error) {
    if (!isMissingTable(error)) console.error('[moduleEvidence.rescoreSeoGeoRuns]', String(error.message).split('\n')[0]);
    return list;
  }

  return list.map((row) => {
    if (!needsSeoGeoRescore(row)) return row;
    const pages = pageRows.filter((p) => p.run_id === row.id);

    if (pages.length) {
      let complete = true;
      let changed = false;
      let dropped = false;
      const rescored = pages.map((p) => {
        const r = seoGeoPageRescore(p.score, seoGeoFindingsOf(p.storedFacts));
        if (isScoredValue(p.score) && !r.rescored) complete = false;
        if (r.rescored && r.score !== Number(p.score)) changed = true;
        if (r.unscored) dropped = true;
        return {
          id: p.id, url: p.url, status: p.status, score: r.score,
          band: r.rescored ? r.band || p.band : p.band,
          // A page left unscored brings no findings: they described the wall.
          counts: r.unscored ? {} : p.counts,
          findings: r.unscored ? [] : p.findings,
          v1Checks: Boolean(r.v1Checks),
        };
      });
      if (!changed && !dropped) {
        return complete ? { ...row, score_basis: seoGeoRescoredBasis(row.score_basis, null) } : row;
      }
      const rollup = aggregatePages(rescored);
      if (rollup.mean === null) {
        return allPagesRefused(rescored) ? seoGeoBlockedRun(row, rescored) : row;
      }
      const out = { ...row, score: rollup.mean };
      if (complete) out.score_basis = seoGeoRescoredBasis(row.score_basis, rollup);
      if (dropped) {
        out.counts = rollup.counts;
        out.findings = rollup.findings.map(normalizeFinding);
        if (typeof row.band === 'string' && /^\d+ (?:of \d+ )?pages? (?:audited|scored)$/.test(row.band.trim())) {
          out.band = rollupBand(rollup);
        }
      }
      if (Array.isArray(row.payload?.pages)) out.payload = withPageScores(row.payload, rescored);
      return out;
    }

    // A single-page run: the report is on the run row itself.
    const parent = parentRows.find((p) => p.id === row.id);
    const r = seoGeoPageRescore(row.score, seoGeoFindingsOf(parent?.storedFacts));
    if (!r.rescored) return row;
    // The report on the row follows, so the page shows the card's number.
    const report = row.payload?.native?.findings ? { payload: rescoreSeoGeoPageRow(row).payload } : {};
    if (r.unscored) {
      return r.blocked
        ? { ...seoGeoBlockedRun(row, []), ...report }
        : { ...row, score: null, score_max: null, score_basis: null, band: r.band, ...report };
    }
    return { ...row, score: r.score, score_basis: seoGeoRescoredBasis(row.score_basis, null), ...report };
  });
}

/** The re-scored basis, keeping a "Mean of N page score(s)" sentence's page counts. */
function seoGeoRescoredBasis(stored, rollup) {
  if (!/^Mean of \d+ page score\(s\)/.test(String(stored || ''))) return SEO_GEO_RESCORED_BASIS;
  if (rollup) return rollupBasis(rollup, SEO_GEO_RESCORED_BASIS);
  const m = String(stored).match(/^Mean of (\d+) page score\(s\)(?: from [\s\S]*?)?((?:; \d+ pages? not scored[\s\S]*)?)$/);
  return m ? `Mean of ${m[1]} page score(s) from ${SEO_GEO_RESCORED_BASIS}${m[2] || ''}` : SEO_GEO_RESCORED_BASIS;
}

/** A SEO & GEO run whose every page was a wall or a refusal: blocked, no score. */
function seoGeoBlockedRun(row, rescored) {
  return {
    ...row,
    score: null,
    score_max: null,
    score_basis: null,
    band: SEO_GEO_BLOCKED_BAND,
    blocked: true,
    counts: countsFor([]),
    findings: [],
    cardNote: 'The site answered with a bot-protection wall or a refusal instead of its pages, so nothing was measured.',
    ...(Array.isArray(row.payload?.pages) ? { payload: withPageScores(row.payload, rescored) } : {}),
  };
}

/** Stored runs of either per-page module under today's rules (both re-scores). */
async function rescoreStoredRuns(rows) {
  return rescoreSeoGeoRuns(await rescoreAgentRuns(rows));
}

/** A per-page parent stored with no findings: older code closed Soteri's that way (UX-138). */
function lacksFindings(row) {
  return Boolean(row) && PAGE_MODULE_KEYS.includes(row.module_key)
    && !(Array.isArray(row.findings) && row.findings.length);
}

/**
 * The parent's top findings merged from its pages' own, when the parent was
 * stored without any — the same merge refreshRunAggregate writes for new runs.
 * `pageRows` are { url, status, findings }. Returns a new row, or the same one.
 */
function findingsFromPages(row, pageRows) {
  if (!lacksFindings(row) || !Array.isArray(pageRows)) return row;
  const withFindings = pageRows.filter((p) => Array.isArray(p?.findings) && p.findings.length);
  if (!withFindings.length) return row;
  const merged = aggregatePages(withFindings.map((p) => ({ ...p, counts: {}, score: null }))).findings;
  return { ...row, findings: merged.map(normalizeFinding) };
}

/**
 * findingsFromPages for several stored runs at once, reading their page rows in
 * one query. Returns Map(runId → corrected row) for the rows it changed; on any
 * read failure, an empty map (the rows are shown as stored).
 */
async function withPageFindings(rows) {
  const out = new Map();
  const needing = (rows || []).filter((r) => r?.id && lacksFindings(r));
  if (!needing.length || !db.isDatabaseConfigured()) return out;
  let pageRows;
  try {
    pageRows = await db.rows(
      `select run_id, url, status, findings
         from project_module_page_runs
        where run_id = any($1::uuid[])
          and jsonb_typeof(findings) = 'array' and jsonb_array_length(findings) > 0
        order by ordinal asc`,
      [needing.map((r) => r.id)]
    );
  } catch (error) {
    console.warn('[moduleEvidence] page findings unavailable:', error.message);
    return out;
  }
  for (const row of needing) {
    const fixed = findingsFromPages(row, pageRows.filter((p) => p.run_id === row.id));
    if (fixed !== row) out.set(row.id, fixed);
  }
  return out;
}

/**
 * The card line for a site that refused our requests. One sentence, shared, so
 * Hub and Spoke, Tech Audit, SEO & GEO and AI Visibility tell the same story
 * about the same block (UX-036).
 */
function siteRefusedLine(status) {
  const code = Number(status);
  return `The site refused our requests${Number.isFinite(code) && code > 0 ? ` (HTTP ${code})` : ''} — nothing could be read.`;
}

/**
 * A per-page run where no page was read: every page unscored and at least one
 * answered with a refusal or an error page (the band auditPageSeoGeo /
 * auditPageAgentReadiness give it). Returns { status } — the HTTP code when one
 * was recorded — or null when any page was actually measured.
 */
function allPagesRefused(pages) {
  if (!Array.isArray(pages) || !pages.length) return null;
  const isScored = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
  if (pages.some((p) => isScored(p.score))) return null;
  let status = null;
  let refused = false;
  for (const p of pages) {
    const band = String(p.band || '');
    // A refusal, not a missing page: a 404 home is a different problem.
    const http = band.match(/^HTTP (403|429|503)\b/);
    if (http) { refused = true; status = status || Number(http[1]); }
    if (/^Blocked\b/.test(band)) refused = true;
  }
  return refused ? { status } : null;
}

/** The HTTP status a refusal reports in its message ("…(HTTP 429)"), if it is one. */
function refusedStatusIn(message) {
  const m = String(message || '').match(/\bHTTP (403|429|503)\b/);
  return m ? Number(m[1]) : null;
}

/**
 * Hub and Spoke: a finished run whose analysis is no longer stored is not a
 * score. It kept its 51 and ranked as the weakest area while the report behind
 * it was gone (UX-145), so it reads as "re-run needed" instead.
 */
function hubSpokeReportMissing(row) {
  if (!row || row.module_key !== 'hub_spoke') return row;
  if (!['completed', 'completed_with_errors'].includes(row.status) || row.reportRef) return row;
  const note = 'The last analysis finished, but its result is no longer stored. Re-run Hub and Spoke to see it again.';
  return {
    ...row,
    score: null,
    score_max: null,
    score_basis: null,
    counts: {},
    findings: [],
    reportMissing: true,
    note,
    cardNote: 'Re-run needed — the last analysis is no longer stored.',
  };
}

/**
 * AI Visibility: a setup that could not read the site is recorded under its own
 * key (ai_visibility_lite_setup), so the card, which reads ai_visibility_lite,
 * said "Never run" while the module's page said setup failed (UX-036). With no
 * measurement on record, the failed setup is the card's run.
 */
function aiVisibilitySetupFailure(setupRow) {
  if (!setupRow || setupRow.status !== 'failed') return null;
  const status = refusedStatusIn(setupRow.error);
  const reason = String(setupRow.error || '').trim() || 'no reason was recorded';
  return {
    ...setupRow,
    module_key: 'ai_visibility_lite',
    score: null,
    score_max: null,
    score_basis: null,
    counts: {},
    findings: [],
    setupFailed: true,
    // A failed card prints its error, so the refusal wording goes there.
    error: status ? `Setup could not finish. ${siteRefusedLine(status)}` : `Setup did not finish: ${reason}`,
    reportRef: null,
  };
}

module.exports = {
  PAGE_MODULE_KEYS,
  // Exported so a test can assert that `queued` is NOT terminal: that single
  // fact is what makes a freshly enqueued run read as in-flight on the
  // dashboard rather than as one that has already finished.
  TERMINAL,
  refreshRunAggregate,
  followedCrawlRunId,
  salvageInterruptedRun,
  pageRunProgress,
  allowanceMinutes,
  MINUTES_PER_PAGE,
  FLAT_MINUTES,
  GRACE_MINUTES,
  isMissingTable,
  startPageRun,
  completePageRun,
  pageRunsForRun,
  getPageRun,
  aggregatePages,
  rollupBand,
  rollupBasis,
  basisTail,
  rollupFromPayloadPages,
  reconcilePageRun,
  rescoreAgentRuns,
  rescoreAgentPages,
  rescoreSeoGeoRuns,
  rescoreSeoGeoPages,
  rescoreSeoGeoPageRow,
  seoGeoPageRescore,
  seoGeoFactsSql,
  SEO_GEO_RESCORED_BASIS,
  rescoreStoredRuns,
  withNoQuestions,
  NO_QUESTIONS_LINE,
  rescoreAgentPageRow,
  agentChecksSql,
  rescoreAgentPayload,
  agentPageScore,
  findingsFromPages,
  withPageFindings,
  hubSpokeReportMissing,
  aiVisibilitySetupFailure,
  siteRefusedLine,
  refusedStatusIn,
  allPagesRefused,
  MODULE_KEYS,
  MAX_PAYLOAD_CHARS,
  SEVERITIES,
  normalizeSeverity,
  normalizeFinding,
  countsFor,
  trimPayload,
  startRun,
  completeRun,
  failRun,
  latestByModule,
  listRuns,
  getRun,
  sweepStaleRuns,
};
