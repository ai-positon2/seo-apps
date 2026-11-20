// ── The page picker's score colour ───────────────────────────────────────────
//
// Run: npm test --prefix client
//
// SG-15: a page stored at 75 before the SEO & GEO bands moved to 80 / 60 still
// carries the word "Good", and the picker coloured it green from that word.

import { test } from 'node:test';
import assert from 'node:assert';

import { bandTone } from '../pageReportPicker.js';

test('a stored band is read on today\'s 80 / 60 lines when the score is known', () => {
  assert.strictEqual(bandTone('Good', 75), 'warn');
  assert.strictEqual(bandTone('Good', 80), 'pos');
  assert.strictEqual(bandTone('Needs work', 59), 'neg');
  assert.strictEqual(bandTone('Level 3 — Agent Ready', 84), 'pos');
});

test('without a score the band word decides, and an unknown band stays untinted', () => {
  assert.strictEqual(bandTone('Good'), 'pos');
  assert.strictEqual(bandTone('Good', null), 'pos');
  assert.strictEqual(bandTone('Tremendous', 90), null);
  assert.strictEqual(bandTone(null, 90), null);
});
