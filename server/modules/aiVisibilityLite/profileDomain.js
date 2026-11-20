// ── Is the business profile about the project's current domain? ────────────
//
// The profile and its questions are built once, from the primary domain at
// setup. Changing the domain afterwards restarted Competitor Research only, so
// AI Visibility kept asking about the old business and filed the answers under
// the new one: Soteri Skin, moved from position2.com to soteriskin.com, scored
// 0 on 90 answers about Position².
//
// Worked out on read from what the profile already stores (the pages it was
// built from), so no migration is needed and an old profile is caught too.

/** "https://www.Example.com/a" → "example.com"; null when it is not a URL. */
function hostOf(value) {
  if (!value) return null;
  const text = String(value).trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    return url.hostname.toLowerCase().replace(/^www\./, '') || null;
  } catch {
    return null;
  }
}

/**
 * The name a host is registered under, without its ending: "nike" for
 * nike.com, nike.in and www.nike.co.uk. No longer enough to call two hosts the
 * same site (see sameSite); kept for callers that only need the brand stem.
 */
function siteName(host) {
  const parts = String(host || '').split('.').filter(Boolean);
  if (parts.length < 2) return parts[0] || null;
  const last = parts[parts.length - 1];
  const second = parts[parts.length - 2];
  // co.uk, com.au, org.in…: a short second level under a country ending.
  const compound = last.length === 2 && second.length <= 3 && parts.length >= 3;
  return compound ? parts[parts.length - 3] : second;
}

/**
 * The same site: equal hosts (www ignored) or one a subdomain of the other.
 *
 * The same name on another ending used to count too, and it hid the wrong
 * market (AV-13): Nike's profile followed the geo-redirect to nike.in, so a US
 * project was asked 9 of 10 questions about India and ranked against US
 * retailers no Indian answer names. A country site is another market, so a
 * profile built from it is out of date for the project, like Soteri's.
 */
function sameSite(a, b) {
  if (!a || !b) return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/**
 * True when the profile was built from the given domain — or when it cannot
 * tell (a profile with no recorded sources is never called stale).
 *
 * @param {{sourceUrls?: string[]}|null} profile
 * @param {string|null} domain  the project's primary host
 */
function profileMatchesDomain(profile, domain) {
  const current = hostOf(domain);
  const sources = (profile?.sourceUrls || []).map(hostOf).filter(Boolean);
  if (!current || !sources.length) return true;
  return sources.some((h) => sameSite(h, current));
}

/** The domain the profile was built from, for "built for X" wording. */
function profileDomain(profile) {
  return (profile?.sourceUrls || []).map(hostOf).find(Boolean) || null;
}

module.exports = { hostOf, siteName, sameSite, profileMatchesDomain, profileDomain };
