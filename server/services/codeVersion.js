// ── Which build of the code is running ──────────────────────────────────────
//
// Two workers with different code claimed jobs from the production queue for
// two weeks: one predated the scoring fixes of 93a0ea8, and nothing on a run
// said which build had written it (SG-2, AR-4). Every module run now records
// the commit that ran it (`codeVersion` on its payload, a short form in the
// worker id), and a worker told which build to expect refuses to claim jobs
// when it is not that build (EXPECTED_CODE_VERSION, moduleWorker).
//
// Read once: the host's commit variable when it sets one, else `git
// rev-parse HEAD` from the checkout, else 'unknown'. Never throws.

const path = require('path');
const { execFileSync } = require('child_process');

// Commit variables set by the hosts this has run on, or could.
const COMMIT_ENV = [
  'CODE_VERSION', 'RAILWAY_GIT_COMMIT_SHA', 'SOURCE_VERSION', 'GIT_COMMIT', 'GIT_SHA',
  'COMMIT_SHA', 'RENDER_GIT_COMMIT', 'VERCEL_GIT_COMMIT_SHA', 'HEROKU_SLUG_COMMIT',
];
const UNKNOWN = 'unknown';

let cached = null;

/** The commit, from the environment or the checkout. Exposed for tests. */
function resolveVersion({ env = process.env, git = readGitHead } = {}) {
  for (const name of COMMIT_ENV) {
    const value = String(env[name] || '').trim();
    if (value) return value;
  }
  try {
    const head = String(git() || '').trim();
    if (/^[0-9a-f]{7,64}$/i.test(head)) return head;
  } catch { /* no git, or not a checkout: unknown */ }
  return UNKNOWN;
}

function readGitHead() {
  return execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3000,
    windowsHide: true,
  });
}

/** This build's commit, read once. */
function codeVersion() {
  if (cached === null) cached = resolveVersion();
  return cached;
}

/** The first 7 characters, for worker ids and log lines. */
function shortVersion(version = codeVersion()) {
  return version === UNKNOWN ? UNKNOWN : String(version).slice(0, 7);
}

/**
 * Whether this build may claim jobs, given EXPECTED_CODE_VERSION. A short and
 * a full commit of the same build match. With no expectation set, every build
 * may. An expectation this build cannot confirm (version unknown) refuses.
 *
 * @returns {{ ok: boolean, expected: string|null, actual: string, reason: string|null }}
 */
function claimCheck({ expected = process.env.EXPECTED_CODE_VERSION, actual = codeVersion() } = {}) {
  const want = String(expected || '').trim().toLowerCase();
  const have = String(actual || UNKNOWN).trim().toLowerCase();
  if (!want) return { ok: true, expected: null, actual: have, reason: null };
  const ok = have !== UNKNOWN && Math.min(want.length, have.length) >= 7
    && (have.startsWith(want) || want.startsWith(have));
  return {
    ok,
    expected: want,
    actual: have,
    reason: ok ? null : `this build is ${have === UNKNOWN ? 'of an unknown commit' : shortVersion(have)}, `
      + `and EXPECTED_CODE_VERSION is ${want.slice(0, 7)}`,
  };
}

/** Forgets the cached version (tests). */
function _reset() { cached = null; }

module.exports = { COMMIT_ENV, UNKNOWN, resolveVersion, codeVersion, shortVersion, claimCheck, _reset };
