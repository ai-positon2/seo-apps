// ── Addresses a CDN manages for the browser, not pages of the site ──────────
//
// Cloudflare's Email Address Obfuscation rewrites every mailto: link to
// /cdn-cgi/l/email-protection#<encoded>, which its script decodes in the
// browser. Fetched directly the address answers 404, so a crawler that followed
// it charged "Broken internal links" — an error — on every page with an email
// link: Piece of Cake lost 39 points (511 of 519 pages), Eventgroove 16.
// Treated like mailto: — not crawled, not a link target, never broken.
//
// The crawler and analyzer skip them for new crawls. Crawls stored before that
// still hold the findings, so every READ of stored findings leaves them out too
// (isCdnManagedFinding in JS, CDN_MANAGED_FINDING_SQL in a statement): a
// stored crawl scores as it would if it were re-run today.

const CDN_EMAIL_PROTECTION = /\/cdn-cgi\/l\/email-protection/i;
// The same path as a LIKE pattern. No LIKE metacharacters in it to escape.
const CDN_EMAIL_PROTECTION_LIKE = '%/cdn-cgi/l/email-protection%';

/** True for an href or URL the crawler should treat like a mailto: link. */
function isCdnManagedLink(value) {
  return CDN_EMAIL_PROTECTION.test(String(value || ''));
}

/**
 * True for a stored finding about such an address: on the address itself
 * (page-4xx on /cdn-cgi/l/email-protection) or a link to it (broken-internal-links).
 */
function isCdnManagedFinding(finding) {
  return isCdnManagedLink(finding?.url) || isCdnManagedLink(finding?.targetUrl);
}

/**
 * SQL: true for a stored finding instance about such an address. `data` is the
 * expression holding the instance's JSON (crawl_run_finding_instances.data).
 * Use as `and not ${CDN_MANAGED_FINDING_SQL('f.data')}`.
 */
function CDN_MANAGED_FINDING_SQL(data = 'data') {
  return `(coalesce(${data}->>'url', '') ilike '${CDN_EMAIL_PROTECTION_LIKE}'`
    + ` or coalesce(${data}->>'targetUrl', '') ilike '${CDN_EMAIL_PROTECTION_LIKE}')`;
}

module.exports = { isCdnManagedLink, isCdnManagedFinding, CDN_MANAGED_FINDING_SQL };
