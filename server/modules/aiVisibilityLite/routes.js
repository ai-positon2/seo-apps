// ── AI Visibility Lite API ───────────────────────────────────────────────────
//
//   GET    /api/ai-visibility-lite/:projectId              everything the page needs on load
//   POST   /api/ai-visibility-lite/:projectId/setup        identify the business, write 10 prompts
//   GET    /api/ai-visibility-lite/:projectId/setup        poll the latest setup job
//   GET    /api/ai-visibility-lite/:projectId/prompts      the question set
//   POST   /api/ai-visibility-lite/:projectId/prompts      add custom questions
//   PATCH  /api/ai-visibility-lite/:projectId/prompts/:id  edit one
//   DELETE /api/ai-visibility-lite/:projectId/prompts/:id  delete one (a retire — see store.js)
//   POST   /api/ai-visibility-lite/:projectId/run          measure (spends money, capped at 30)
//   GET    /api/ai-visibility-lite/:projectId/runs         run history and what is left of the budget
//   GET    /api/ai-visibility-lite/:projectId/report       the report, rebuilt from stored captures
//
// Every handler derives workspace access server-side through projectAccess.
// There is no route here that takes a workspace id from the client and trusts
// it. Reading is 'view'.
//
// Writes split by what they SPEND, following v1's reasoning:
//
//   'editProjectSettings' — setup and prompt edits. Setup makes model calls,
//                           and a prompt is the thing a run spends money
//                           measuring. Contributors hold 'startRun' and must
//                           not be able to rewrite what gets measured.
//   'startRun'            — the run itself, matching every other module's run
//                           button.
//
// Both long jobs are DETACHED: the run row opens synchronously so the 202
// carries a real id to poll, and the work continues after the response is sent.

const express = require('express');
const projectAccess = require('../../services/projectAccess');
const projectsStore = require('../projects/store');
const moduleEvidence = require('../projects/moduleEvidence');
const store = require('./store');
const { profileMatchesDomain, profileDomain } = require('./profileDomain');
const setup = require('./setup');
const runner = require('./run');
const report = require('./report');
const surfacesLib = require('./surfaces');
const { healthForRun, surfacesWithHealth } = require('./runHealth');
const liveVersion = require('./liveVersion');
const { MAX_PROMPTS, AUTO_PROMPT_COUNT } = require('./models');
const { classifyTones, TONE_VERSION } = require('./describe');
const { extractAnswerBrands, BRANDS_VERSION } = require('./answerBrands');
const { namesBrand, prominenceOf, competitorsNamed } = require('../aiVisibility/capture');

/**
 * Re-decide `mentioned` for stored answers against the CURRENT name list.
 *
 * The column was written at capture time with whatever names the profile had
 * then — which for some projects included products the business only offers
 * (see brandNames.js). Re-deciding on read, with the same matcher capture
 * used, means a corrected name list fixes every existing report at once,
 * without rewriting stored evidence. A failed capture stays null: there is
 * no answer to re-read.
 */
function rematch(captures, brand, competitors = []) {
  const names = [brand.name, ...(brand.aliases || [])].filter(Boolean);
  if (!names.length) return captures;
  return captures.map((c) => {
    if (c.mentioned === null || c.mentioned === undefined || !c.answerText) return c;
    return {
      ...c,
      mentioned: namesBrand(c.answerText, names),
      prominence: prominenceOf(c.answerText, names),
      // Competitors too, against the CURRENT list — one added after a run
      // counts on the answers already stored, not only on the next run's.
      competitorsMentioned: competitorsNamed(c.answerText, competitors),
    };
  });
}

const router = express.Router({ mergeParams: true });

function handleError(res, e, where) {
  if (e && e.status) {
    return res.status(e.status).json({
      error: e.message,
      code: e.code || undefined,
      // A cap refusal is only actionable if it says what is left.
      budget: e.budget || undefined,
    });
  }
  console.error(`[aiVisibilityLite.${where}]`, e?.stack || e?.message || e);
  res.status(500).json({ error: 'Something went wrong reading AI visibility.' });
}

async function projectViewFor(access) {
  const domains = await projectsStore.listDomains(access.project.id);
  return projectsStore.projectView(access.project, domains);
}

/**
 * One run row as the page reads it, with its per-model health. `partial` and
 * `errorSummary` say in words what a run that lost a model lost — the stored
 * status alone reads 'completed' for those.
 */
function runView(run, captureRows = null) {
  const health = healthForRun(run.payload, captureRows?.get(String(run.id)) || null);
  return {
    runId: run.id,
    status: run.status,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    score: run.score,
    error: run.error || null,
    partial: Boolean(health?.partial),
    errorSummary: health?.partial ? health.summary : null,
    health,
  };
}

const IN_FLIGHT_STATUSES = new Set(['queued', 'running']);

// A finished run's captures never change, so its rows are read once per
// process — /runs and latestRun are polled. Bounded; oldest dropped first.
const healthRowsCache = new Map(); // `${projectId}:${runId}` -> rows
const HEALTH_ROWS_CACHE_MAX = 500;

/**
 * The capture rows of the finished measurement runs that predate stored
 * health, so their failures are pinned on the model that failed rather than
 * guessed from the error's wording. One small read; an empty Map on any error
 * (the wording fallback still applies).
 */
async function healthRowsFor(projectId, runs, moduleKey = runner.MODULE_KEY) {
  const out = new Map();
  if (moduleKey !== runner.MODULE_KEY) return out;
  const ids = (runs || [])
    .filter((r) => r && !r.payload?.health && !IN_FLIGHT_STATUSES.has(r.status))
    .map((r) => String(r.id));
  const missing = [];
  for (const id of ids) {
    const hit = healthRowsCache.get(`${projectId}:${id}`);
    if (hit) out.set(id, hit); else missing.push(id);
  }
  if (!missing.length) return out;
  let read;
  try {
    read = await store.captureHealthRows(projectId, missing);
  } catch {
    return out; // not cached: the next call tries again
  }
  for (const id of missing) {
    const rows = read.get(id) || [];
    if (rows.length) out.set(id, rows);
    healthRowsCache.set(`${projectId}:${id}`, rows);
    if (healthRowsCache.size > HEALTH_ROWS_CACHE_MAX) healthRowsCache.delete(healthRowsCache.keys().next().value);
  }
  return out;
}

/** The latest run of one module key, flattened for polling. */
async function latestRun(projectId, moduleKey) {
  const runs = await moduleEvidence.listRuns(projectId, moduleKey, { limit: 1 }).catch(() => []);
  const run = runs[0];
  if (!run) return null;
  const rows = await healthRowsFor(projectId, [run], moduleKey);
  return { ...runView(run, rows), payload: run.payload || null };
}

/**
 * The most recent run that actually produced descriptors, PLUS every run's own
 * sentiment score (for report.build's composite `score` — see its runSentiment
 * doc), from one shared fetch.
 *
 * `panelLook` stays small (a handful of runs): beyond that the descriptor
 * artefact is old enough that showing it unlabelled would be worse than
 * showing nothing, and the caller renders the empty state instead. `look`
 * (the sentiment history) goes back further, because compositeScore reweights
 * around a missing perception reading anyway — an old one is still better than
 * none, as long as its own date travels with it, which sentimentByRun carries.
 */
async function describedHistory(projectId, { panelLook = 5, look = 100 } = {}) {
  const runs = await moduleEvidence
    .listRuns(projectId, runner.MODULE_KEY, { limit: look })
    .catch(() => []);

  let latest = null;
  for (const run of runs.slice(0, panelLook)) {
    const payload = run.payload?.described;
    if (!payload) continue;
    latest = {
      payload,
      // finished_at, not created_at: the descriptors describe the answers as
      // they were when the run closed.
      at: run.finished_at || run.created_at || null,
      runId: run.id,
    };
    break;
  }

  const sentimentByRun = new Map();
  // Every run's per-answer tones, pooled — report.js keys them by run, prompt
  // and engine, so which run they were stored on does not matter to it.
  const answerTones = [];
  const answerBrands = [];
  for (const run of runs) {
    for (const t of run.payload?.answerTones || []) answerTones.push({ ...t, runId: t.runId || run.id });
    for (const b of run.payload?.answerBrands || []) answerBrands.push({ ...b, runId: b.runId || run.id });
    const score = run.payload?.described?.sentiment?.score;
    if (typeof score !== 'number' || !Number.isFinite(score)) continue;
    sentimentByRun.set(run.id, { score, at: run.finished_at || run.created_at || null });
  }

  // Runs still measuring: their answers are saved before they are read for
  // tone and names and before the run closes, so the live report leaves them
  // out until the run is finished.
  const unfinishedRunIds = new Set(runs
    .filter((r) => IN_FLIGHT_STATUSES.has(r.status))
    .map((r) => String(r.id)));

  return {
    latest, sentimentByRun, answerTones, answerBrands, unfinishedRunIds,
  };
}

// ── The page load ──────────────────────────────────────────────────────────

/**
 * Everything the screen needs in one call.
 *
 * One request rather than five, because the page cannot render anything
 * sensible until it knows all of it: whether setup has run, how many questions
 * there are, how many runs are left, and whether the providers are even
 * configured. Five round trips would render four intermediate states nobody
 * wants to see.
 */
router.get('/:projectId', async (req, res) => {
  try {
    const access = await projectAccess.requireProject(req, req.params.projectId, 'view');
    const projectId = access.project.id;

    const [profile, prompts, budget, setupRun, measureRun] = await Promise.all([
      store.getProfile(projectId),
      store.listPrompts(projectId),
      store.runBudget(projectId),
      latestRun(projectId, setup.MODULE_KEY),
      latestRun(projectId, runner.MODULE_KEY),
    ]);

    // The newest run that finished with answers — a run still in flight has no
    // health yet, and must not wipe out what the last one found.
    const finished = measureRun?.health
      ? measureRun
      : await moduleEvidence.listRuns(projectId, runner.MODULE_KEY, { limit: 5 })
        .then(async (rows) => {
          const captureRows = await healthRowsFor(projectId, rows);
          return rows.map((r) => runView(r, captureRows)).find((r) => r.health) || null;
        })
        .catch(() => null);

    res.json({
      profile,
      prompts,
      promptCap: MAX_PROMPTS,
      autoPromptCount: AUTO_PROMPT_COUNT,
      budget,
      setup: setupRun,
      latestRun: measureRun,
      // The newest finished run's health, for the "latest run was partial"
      // banner even while a newer run is in flight.
      lastFinishedRun: finished ? { ...finished, payload: undefined } : null,
      // Which providers can actually answer, and why not when they cannot. The
      // page says so up front rather than letting someone spend a run to find
      // out a key is missing — or that a key is set but was rejected last time.
      surfaces: surfacesWithHealth(surfacesLib.availability(), finished?.health || null, finished?.finishedAt || null),
    });
  } catch (e) { handleError(res, e, 'status'); }
});

// ── Setup: identify the business, write the questions ──────────────────────

router.post('/:projectId/setup', async (req, res) => {
  try {
    const access = await projectAccess.requireProject(
      req, req.params.projectId, 'editProjectSettings',
    );
    const project = await projectViewFor(access);
    const regenerate = req.body?.regenerate === true;

    const existing = await store.listPrompts(access.project.id);
    if (existing.length && !regenerate) {
      return res.status(409).json({
        error: 'This project already has its questions. Pass regenerate to rewrite them.',
        code: 'already_set_up',
      });
    }

    // Opened synchronously so the 202 below carries an id the client can poll
    // the instant it starts. The work itself is multi-second.
    const run = await setup.start({ access });

    setup.complete({ access, project, run, regenerate })
      .then(() => liveVersion.bump(access.project.id))
      .then(() => (
        // The first measurement follows setup without anyone pressing anything
        // — saving the project is meant to be the whole interaction. Starts
        // nothing if this project has measured before, so a regenerate on a
        // live project does not spend a run.
        runner.startFirstMeasurement({ access, project, trigger: 'auto_setup' })
      ))
      .catch((e) => {
        // complete() already closed the run row as failed. Nothing to do here but
        // keep the rejection from becoming an unhandled one.
        console.error('[aiVisibilityLite.setup]', e?.message || e);
      });

    res.status(202).json({ runId: run.id, status: 'running' });
  } catch (e) { handleError(res, e, 'setup'); }
});

router.get('/:projectId/setup', async (req, res) => {
  try {
    const access = await projectAccess.requireProject(req, req.params.projectId, 'view');
    res.json({ setup: await latestRun(access.project.id, setup.MODULE_KEY) });
  } catch (e) { handleError(res, e, 'setup.poll'); }
});

// ── Prompts ────────────────────────────────────────────────────────────────

router.get('/:projectId/prompts', async (req, res) => {
  try {
    const access = await projectAccess.requireProject(req, req.params.projectId, 'view');
    const prompts = await store.listPrompts(access.project.id, {
      includeRetired: req.query.includeRetired === 'true',
    });
    res.json({ prompts, cap: MAX_PROMPTS, used: prompts.filter((p) => p.active).length });
  } catch (e) { handleError(res, e, 'prompts.list'); }
});

router.post('/:projectId/prompts', async (req, res) => {
  try {
    const access = await projectAccess.requireProject(
      req, req.params.projectId, 'editProjectSettings',
    );
    // Accepts one or many. The UI adds one at a time; a paste of several is the
    // obvious next request and costs nothing to support now.
    const body = req.body?.prompts || (req.body?.text ? [{ text: req.body.text, intent: req.body.intent }] : []);
    if (!body.length) {
      return res.status(400).json({ error: 'Send a prompt to add.', field: 'text' });
    }

    const result = await store.addPrompts({ access, prompts: body, source: 'custom' });
    if (result.added?.length) liveVersion.bump(access.project.id);
    res.status(result.added.length ? 201 : 200).json(result);
  } catch (e) { handleError(res, e, 'prompts.add'); }
});

router.patch('/:projectId/prompts/:promptId', async (req, res) => {
  try {
    const access = await projectAccess.requireProject(
      req, req.params.projectId, 'editProjectSettings',
    );
    const prompt = await store.updatePrompt({
      access,
      promptId: req.params.promptId,
      text: req.body?.text,
      intent: req.body?.intent,
    });
    liveVersion.bump(access.project.id);
    res.json({ prompt });
  } catch (e) { handleError(res, e, 'prompts.update'); }
});

router.delete('/:projectId/prompts/:promptId', async (req, res) => {
  try {
    const access = await projectAccess.requireProject(
      req, req.params.projectId, 'editProjectSettings',
    );
    const prompt = await store.deletePrompt({ access, promptId: req.params.promptId });
    liveVersion.bump(access.project.id);
    // null means it was already deleted. Not an error — the only way to get
    // here twice is a double-click.
    res.json({ deleted: true, prompt });
  } catch (e) { handleError(res, e, 'prompts.delete'); }
});

// ── Measuring ──────────────────────────────────────────────────────────────

router.post('/:projectId/run', async (req, res) => {
  try {
    const access = await projectAccess.requireProject(req, req.params.projectId, 'startRun');
    const project = await projectViewFor(access);

    // The cap, checked before the run row opens. runOnce checks it again after
    // opening to settle a race; this one is what makes the refusal cheap and
    // gives the client a body it can render.
    await runner.assertRunnable(access.project.id);

    const started = runner.runOnce({ access, project, trigger: 'manual' });

    // Detached, like setup: a full run is minutes, and a request held open for
    // that long is a request that times out somewhere in between. Older
    // answers never read for tone or recommendations are read after it — the
    // run is the paid action, a page view is not (AV-8).
    started
      .then(() => backfillAfterRun(access.project))
      .catch((e) => {
        console.error('[aiVisibilityLite.run]', e?.message || e);
      });

    const budget = await store.runBudget(access.project.id);
    res.status(202).json({ status: 'running', budget });
  } catch (e) { handleError(res, e, 'run'); }
});

router.get('/:projectId/runs', async (req, res) => {
  try {
    const access = await projectAccess.requireProject(req, req.params.projectId, 'view');
    const projectId = access.project.id;
    const limit = Math.min(Number(req.query.limit) || 30, 100);

    const [runs, budget] = await Promise.all([
      moduleEvidence.listRuns(projectId, runner.MODULE_KEY, { limit }).catch(() => []),
      store.runBudget(projectId),
    ]);

    const captureRows = await healthRowsFor(projectId, runs);

    res.json({
      budget,
      runs: runs.map((r) => {
        const view = runView(r, captureRows);
        const cov = r.payload?.coverage || null;
        return {
          id: r.id,
          status: r.status,
          score: r.score,
          scoreBasis: r.score_basis,
          startedAt: r.started_at,
          finishedAt: r.finished_at,
          error: r.error || null,
          // A run that lost a whole model still closes as 'completed'; these
          // say so, grouped by model and plain reason.
          partial: view.partial,
          errorSummary: view.errorSummary,
          answers: cov ? { total: cov.total, measured: cov.measured, failed: cov.failed } : null,
          models: view.health ? view.health.engines.map((e) => ({
            engine: e.engine, label: e.label, attempted: e.attempted, failed: e.failed,
          })) : [],
        };
      }),
    });
  } catch (e) { handleError(res, e, 'runs'); }
});

// ── The report ─────────────────────────────────────────────────────────────

/**
 * The live report for a project — the one the report page shows, built from
 * every stored answer re-matched against the current brand and competitors.
 *
 * Shared with the dashboard card (projects/overview.js) so the card shows THIS
 * score. The card used to show the score stored when the run finished, computed
 * by v1's scoring (scoring.summarise), while this report scores with
 * report.js's composite — two formulas over the same answers, so Gentle
 * Dental's card read 43 beside a report reading 47.
 *
 * @returns {Promise<null | { built, budget, prompts, captures, checked, brand,
 *   nameCheck, described, answerTones, answerBrands }>} null when nothing was measured
 */
async function buildLiveReport(projectRow, { from = null, to = null, budget: wantBudget = true } = {}) {
  const projectId = projectRow.id;
  const domains = await projectsStore.listDomains(projectId);
  const project = projectsStore.projectView(projectRow, domains);

  const [allCaptures, prompts, profile, budget, history] = await Promise.all([
    store.capturesForProject(projectId),
    store.listPrompts(projectId),
    store.getProfile(projectId),
    wantBudget ? store.runBudget(projectId) : Promise.resolve(null),
    describedHistory(projectId),
  ]);
  // Only finished runs' answers: a run still measuring has saved answers it
  // has not yet read for tone or names, and has not closed. Mid-run, the
  // report (and the dashboard card and module panel built from it) keeps
  // showing the last finished figures.
  const captures = allCaptures.filter((c) => !c.runId || !history.unfinishedRunIds.has(String(c.runId)));
  if (!captures.length) return { built: null, budget, prompts, captures };

  // A profile built for a different domain: the project moved, and every answer
  // on file is about the old business. No score until it is rebuilt.
  const primaryHost = project.primaryDomain?.host || null;
  if (profile && !profileMatchesDomain(profile, primaryHost)) {
    return {
      built: null, budget, prompts, captures,
      profileStale: { builtFor: profileDomain(profile), businessName: profile.businessName, domain: primaryHost },
    };
  }

  // Competitors as well as the brand: the comparison table, share of
  // mentions and the 'competitor' source category all need them, and
  // identityFor already merges the project's configured domains with the
  // names the profile found on the site.
  const identity = await runner.identityFor(project, profile);
  const { brand, nameCheck } = identity;

  // The descriptor and sentiment history come from runs' payloads rather
  // than being recomputed here: they cost a model call, so they are produced
  // once when a run happens and read back afterwards. `described` is the
  // NEWEST RUN THAT HAS THEM (a failed or running latest run must not blank
  // the panel); `sentimentByRun` is each run's own reading, which
  // report.build's composite score needs.
  const {
    latest: described, sentimentByRun, answerTones, answerBrands,
  } = history;

  // Configured competitors under the names the answers actually use for
  // them ("Foot Locker" for footlocker.com), then every stored answer
  // re-matched against the current brand and competitor lists.
  const competitors = report.enrichCompetitors(identity.competitors, captures, answerBrands);
  const checked = rematch(captures, brand, competitors);

  const built = report.build({
    captures: checked,
    prompts,
    brand,
    competitors,
    options: { from, to },
    runSentiment: sentimentByRun,
    answerTones,
    answerBrands,
  });
  return { built, budget, prompts, captures, checked, brand, nameCheck, described, answerTones, answerBrands };
}

router.get('/:projectId/report', async (req, res) => {
  try {
    const access = await projectAccess.requireProject(req, req.params.projectId, 'view');
    const projectId = access.project.id;
    const live = await buildLiveReport(access.project, { from: req.query.from || null, to: req.query.to || null });

    if (live.profileStale) {
      return res.json({
        state: 'profile_stale',
        budget: live.budget,
        promptsLive: live.prompts.length,
        profileStale: live.profileStale,
        report: null,
      });
    }

    if (!live.built) {
      // Not an error and not an empty report — a state. A project that has
      // never run has no numbers, and inventing zeroes for it is the failure
      // this whole module is careful about.
      return res.json({
        state: 'not_run',
        budget: live.budget,
        promptsLive: live.prompts.length,
        report: null,
      });
    }

    // Answers not yet read for tone (sentiment) or for who they recommend
    // (gaps, competitor suggestions) — runs from before either existed. A
    // page view no longer starts that reading (AV-8): it was a paid model call
    // on a GET that wrote run payloads and changed the next view's figures.
    // The run starts it (backfillAfterRun); a read only says whether one is
    // in progress so the page can re-read when it lands.
    const analysing = backfillState(projectId);

    res.json({
      state: 'ok',
      budget: live.budget,
      report: live.built,
      described: live.described?.payload || null,
      describedAt: live.described?.at || null,
      describedRunId: live.described?.runId || null,
      sentimentAnalysing: analysing.tones,
      gapsAnalysing: analysing.brands,
      // Which names count as a mention of this business, and which of the
      // profile's names were set aside and why — shown on Setup & runs.
      nameCheck: live.nameCheck,
    });
  } catch (e) { handleError(res, e, 'report'); }
});

// ── Backfill: read stored answers that were never read ─────────────────────
//
// Two per-answer readings are stored on runs — tone (describe.classifyTones,
// for sentiment) and who the answer recommends (answerBrands.js, for gaps and
// competitor suggestions). Runs from before either existed have none, and a
// version bump makes older readings stale. Started after a manual run
// finishes, never by a report read (AV-8): opening a page must not spend
// money or move the figures it shows.
//
// One job per project at a time (a second read while it runs just reports it
// running), and an answer tried once in this process is not retried — one the
// model could not back with a quote would otherwise be re-read, and re-billed,
// on every load.

const BACKFILL_CAP = 200;
const backfillJobs = new Map(); // projectId -> {tones, brands}
const backfillTried = new Map(); // `${kind}:${projectId}` -> Set of keys

function pendingFor(kind, projectId, rows, done) {
  const triedKey = `${kind}:${projectId}`;
  if (!backfillTried.has(triedKey)) backfillTried.set(triedKey, new Set());
  const tried = backfillTried.get(triedKey);
  const pending = rows
    .filter((c) => {
      const key = report.toneKey(c.runId, c.promptId, c.engine);
      return !done.has(key) && !tried.has(key);
    })
    .slice(0, BACKFILL_CAP);
  pending.forEach((c) => tried.add(report.toneKey(c.runId, c.promptId, c.engine)));
  return pending;
}

async function saveByRun(items, save) {
  const byRun = new Map();
  for (const item of items) {
    if (!byRun.has(item.runId)) byRun.set(item.runId, []);
    byRun.get(item.runId).push(item);
  }
  for (const [runId, list] of byRun) {
    // eslint-disable-next-line no-await-in-loop
    await save(runId, list);
  }
}

/** Whether a backfill is running for this project — read-only, starts nothing. */
function backfillState(projectId) {
  return backfillJobs.get(projectId)?.state || { tones: false, brands: false };
}

/**
 * After a run: rebuild the live report's inputs and read whatever older
 * answers still lack a tone or a recommendation reading. Never throws.
 */
async function backfillAfterRun(projectRow) {
  try {
    const live = await buildLiveReport(projectRow, { budget: false });
    if (!live?.built || live.profileStale) return;
    startBackfill({
      projectId: projectRow.id,
      captures: live.checked,
      brand: live.brand,
      answerTones: live.answerTones,
      answerBrands: live.answerBrands,
    });
  } catch (e) {
    console.warn(`[aiVisibilityLite] project ${projectRow?.id}: backfill after run not started (${e.message})`);
  }
}

/** @returns {{tones: boolean, brands: boolean}} which readings are being filled in */
function startBackfill({
  projectId, captures, brand, answerTones, answerBrands,
}) {
  if (backfillJobs.has(projectId)) return backfillJobs.get(projectId).state;
  if (!brand?.name) return { tones: false, brands: false };

  const readable = captures.filter((c) => c.runId && c.status === 'captured' && c.answerText);
  const keysOf = (list, version) => new Set(list
    .filter((x) => x.v === version)
    .map((x) => report.toneKey(x.runId, x.promptId, x.engine)));

  // Tone only matters for answers that name the client; who an answer
  // recommends matters for every answer.
  const toneRows = pendingFor('tones', projectId, readable.filter((c) => c.mentioned === true), keysOf(answerTones, TONE_VERSION));
  const brandRows = pendingFor('brands', projectId, readable, keysOf(answerBrands, BRANDS_VERSION));
  const state = { tones: toneRows.length > 0, brands: brandRows.length > 0 };
  if (!state.tones && !state.brands) return state;

  const job = Promise.all([
    toneRows.length ? classifyTones({ rows: toneRows, brand })
      .then((tones) => saveByRun(tones, (runId, list) => store.appendRunTones(projectId, runId, list)))
      .then(() => console.log(`[aiVisibilityLite] project ${projectId}: read ${toneRows.length} answers for sentiment`))
      : null,
    brandRows.length ? extractAnswerBrands({ rows: brandRows, brand })
      .then((found) => saveByRun(found, (runId, list) => store.appendRunBrands(projectId, runId, list)))
      .then(() => console.log(`[aiVisibilityLite] project ${projectId}: read ${brandRows.length} answers for who they recommend`))
      : null,
  ])
    .catch((e) => console.warn(`[aiVisibilityLite] project ${projectId}: backfill failed (${e.message})`))
    .finally(() => {
      backfillJobs.delete(projectId);
      // New tones and brand readings change the report's figures.
      liveVersion.bump(projectId);
    });

  backfillJobs.set(projectId, { job, state });
  return state;
}

module.exports = router;
// The live report, for the dashboard card (projects/overview.js).
module.exports.buildLiveReport = buildLiveReport;
// For tests.
module.exports.healthRowsFor = healthRowsFor;
