// ── What a module card's number is from, said where the default view sees it ─
//
// The Minimal view used to hide every date, coverage line and note on a card
// (score audit TA-6, OV-10, AV-5, AV-11, CR-10, SG-7): a 47-day-old crawl and a
// homepage-only score read like fresh, whole-site results. These are the lines
// that stay visible: one per card saying when and over what, one for anything
// that moved the score by hand (hidden checks, archived topics), and the
// "Scores from <date>" line above the grid.
//
// The server now writes `evidenceLine` and `adjustmentNote` on each card; the
// fallbacks below rebuild them from the fields older servers already send, so
// a card is never left without a date.
//
// Plain ES module, no JSX, so the node test runner can load it.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_MS = 86400000;
// Past this, a date line says how old it is: the plan's "age shown when >28 days".
export const STALE_AFTER_DAYS = 28;

/** "30 Sep" — the year only when it is not this year. Null for no date. */
export function shortDate(input, now = Date.now()) {
  const t = input ? new Date(input).getTime() : NaN;
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  const sameYear = d.getUTCFullYear() === new Date(now).getUTCFullYear();
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${sameYear ? '' : ` ${d.getUTCFullYear()}`}`;
}

/** Whole days since `input`, or null. */
export function ageDays(input, now = Date.now()) {
  const t = input ? new Date(input).getTime() : NaN;
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / DAY_MS)) : null;
}

const FINISHED = new Set(['completed', 'completed_with_errors']);

/** A card whose number is a stored, finished measurement. */
function hasFigure(m) {
  if (!m || m.blocked === true || !FINISHED.has(m.status)) return false;
  if (m.metric) return Number.isFinite(m.metric.value);
  return Boolean(m.scored) && Number.isFinite(m.score);
}

/** SEO & GEO scored at project setup: the homepage alone (SG-7). */
export function isHomepageOnly(m) {
  if (!m) return false;
  if (m.homepageOnly === true) return true;
  return /homepage only/i.test(String(m.note || '')) || /homepage only/i.test(String(m.coverage || ''));
}

/** "GEO held on 3 of 3 pages" for the SEO & GEO card, or null (SG-3). */
export function geoHoldLine(m) {
  if (!m || m.key !== 'seo_geo') return null;
  if (typeof m.geoHoldNote === 'string' && m.geoHoldNote) return m.geoHoldNote;
  const held = m.sideScores?.geoDetail?.capped;
  const pages = m.sideScores?.pages;
  if (!Number.isFinite(held) || held <= 0) return null;
  return Number.isFinite(pages) && pages > 1
    ? `GEO held on ${held} of ${pages} pages by a rule-based check; the overall score is not held`
    : 'GEO held by a rule-based check; the overall score is not held';
}

/**
 * The card's one visible "when, and over what" line.
 *
 * The server's `evidenceLine` when it sends one ("Crawl of 30 Sep · 1,704 of
 * 1,850 HTML pages"). Otherwise the date the card already carries and its
 * coverage line. Null for a card with nothing finished to date.
 */
export function cardEvidenceLine(m, now = Date.now()) {
  if (!m) return null;
  if (typeof m.evidenceLine === 'string' && m.evidenceLine.trim()) return m.evidenceLine.trim();
  if (!FINISHED.has(m.status) || !m.updatedAt) return null;
  const day = shortDate(m.updatedAt, now);
  if (!day) return null;
  const age = ageDays(m.updatedAt, now);
  const when = (m.key === 'technical' ? `Crawl of ${day}` : day)
    + (age !== null && age > STALE_AFTER_DAYS ? ` (${age} days old)` : '');
  if (m.key === 'seo_geo' && isHomepageOnly(m)) return `Homepage only · ${when}`;
  return [when, m.coverage].filter(Boolean).join(' · ');
}

/**
 * What changed the score by hand, said beside it (TA-3, HS-11): the server's
 * `adjustmentNote` ("2 checks hidden (+11 points; 71 with them)"), else the
 * hidden-checks note older servers put in the hidden detail line.
 */
export function cardAdjustmentNote(m) {
  if (!m) return null;
  if (typeof m.adjustmentNote === 'string' && m.adjustmentNote.trim()) return m.adjustmentNote.trim();
  if (typeof m.hiddenChecksNote === 'string' && m.hiddenChecksNote.trim()) return m.hiddenChecksNote.trim();
  return null;
}

/**
 * The detail line with the notes already shown elsewhere on the card taken
 * out, so the Advanced view does not say the same thing twice.
 */
export function cardSupportLine(m, shown = []) {
  if (!m) return null;
  const said = shown.filter(Boolean).join(' ');
  const coverage = m.coverage && !said.includes(m.coverage) ? m.coverage : null;
  let detail = m.detail || null;
  for (const note of [m.hiddenChecksNote, m.adjustmentNote]) {
    if (detail && note && said.includes(note)) {
      detail = detail.replace(` · ${note}`, '').replace(note, '').trim() || null;
    }
  }
  return [coverage, detail].filter(Boolean).join(' · ') || null;
}

/**
 * The oldest date among the scores on screen (OV-10, OV-16): "Latest evidence"
 * took the newest date of any module in any state, so a failed run from
 * yesterday made 47-day-old scores look current. Only finished cards with a
 * figure count, and the hidden scraped module (`card: false`) is left out.
 */
export function oldestScoreAt(modules = []) {
  const times = (modules || [])
    .filter((m) => m && m.card !== false && hasFigure(m))
    .map((m) => new Date(m.updatedAt).getTime())
    .filter(Number.isFinite);
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
}

/** "Scores from 30 Sep" (+ "(47 days old)" past 28 days), or null. */
export function scoresFromLabel(modules = [], now = Date.now()) {
  const at = oldestScoreAt(modules);
  if (!at) return null;
  const age = ageDays(at, now);
  return `Scores from ${shortDate(at, now)}${age !== null && age > STALE_AFTER_DAYS ? ` (${age} days old)` : ''}`;
}

/**
 * Whether a Hub & Spoke analysis was scored with the current (v2) method
 * (HS-02). Every stored analysis before the stamp was v1, so no stamp means
 * the earlier method, and the v2 formula must not be quoted for it.
 */
export function isCurrentHubMethod(version) {
  if (version === null || version === undefined || version === '') return false;
  const n = Number(String(version).replace(/^v/i, ''));
  return Number.isFinite(n) && n >= 2;
}

export const EARLIER_HUB_METHOD_TEXT = 'This analysis used the earlier method; re-run for the current one.';
