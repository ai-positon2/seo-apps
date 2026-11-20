// ── AI Visibility overview: rank, ties and the sentence under the headline ──
//
// UX-103: no 'LEADING' / 'ranks #1' on a tie or when nobody was named.
// UX-009/033: 'isn’t tracking any competitors' only when there are none.
// UX-008: an empty period names the last measurement instead of 'never'.
// AV-1: no verdict unless a rival is named 3+ times over 10+ answers.
// AV-9: 5% is 'about 1 in 20', not '1 in 10'.
//
// Run: npm test --prefix client

import { test } from 'node:test';
import assert from 'node:assert';

import { standingOf, emptyHeadline, mentionPhrase } from '../standing.js';

const brand = (name, named, answers, isClient = false) => ({
  name,
  isClient,
  named,
  answers,
  namedRate: answers
    ? { value: named / answers, display: `${((named / answers) * 100).toFixed(1)}%` }
    : { value: null, display: '—' },
});
const report = (brands, answersMeasured = 20) => ({
  brands,
  meta: { answersMeasured },
  headline: { namedRate: { value: brands.find((b) => b.isClient)?.namedRate.value ?? null } },
});

test('both at 0%: no verdict, and a sentence that says nobody was named', () => {
  const s = standingOf(report([brand('Position²', 0, 20, true), brand('Thrive Agency', 0, 20)]));
  assert.strictEqual(s.verdict, null);
  assert.match(s.sentence, /Neither Position² nor Thrive Agency was named in any of the 20 answers/);
  assert.doesNotMatch(s.sentence, /#1/);
});

test('a tie at the top is TIED, not LEADING', () => {
  const s = standingOf(report([brand('Acme', 5, 20, true), brand('Rival', 5, 20)]));
  assert.strictEqual(s.verdict, 'TIED');
  assert.strictEqual(s.rank, 1);
  assert.match(s.sentence, /level with Rival at 25\.0%/);
});

test('a real lead is LEADING', () => {
  const s = standingOf(report([brand('Acme', 6, 20, true), brand('Rival', 5, 20)]));
  assert.strictEqual(s.verdict, 'LEADING');
  assert.match(s.sentence, /ranks #1 of the 2 brands/);
});

test('rank counts only brands strictly ahead, whatever the list order', () => {
  const s = standingOf(report([brand('A', 8, 20), brand('Acme', 3, 20, true), brand('B', 3, 20), brand('C', 1, 20)]));
  assert.strictEqual(s.rank, 2);
  assert.strictEqual(s.tied, true);
});

test('competitors tracked but no answers: no "add competitors" copy', () => {
  const s = standingOf(report([brand('Acme', 0, 0, true), brand('Five9', 0, 0), brand('Genesys', 0, 0)], 0));
  assert.doesNotMatch(s.sentence, /isn’t tracking any competitors/);
  assert.match(s.sentence, /Nothing was measured in this period/);
});

test('no competitors at all: the add-competitors hint stays', () => {
  const s = standingOf(report([brand('Acme', 3, 20, true)]));
  assert.match(s.sentence, /isn’t tracking any competitors/);
});

test('an empty period names the last measurement; a project never measured says so', () => {
  assert.match(emptyHeadline({ meta: { lastMeasuredAt: '2026-10-01T10:00:00Z' } }), /last measured/);
  assert.strictEqual(emptyHeadline({ meta: {} }), 'No AI answers measured yet.');
});

test('rivals never named: no LEADING, and the sentence says no competitor appears', () => {
  const s = standingOf(report([brand('Nike', 46, 60, true), brand('Foot Locker', 0, 60), brand('Hibbett', 0, 60)], 60));
  assert.strictEqual(s.verdict, null);
  assert.match(s.sentence, /No tracked competitor appears in these answers\./);
  assert.doesNotMatch(s.sentence, /#1/);
});

test('a rival named only twice is not a race either', () => {
  const s = standingOf(report([brand('Acme', 9, 30, true), brand('Rival', 2, 30)], 30));
  assert.strictEqual(s.verdict, null);
  assert.match(s.sentence, /No tracked competitor appears in these answers often enough/);
});

test('fewer than 10 measured answers: no verdict, whatever the rivals did', () => {
  const s = standingOf(report([brand('Acme', 4, 9, true), brand('Rival', 3, 9)], 9));
  assert.strictEqual(s.verdict, null);
  assert.match(s.sentence, /Only 9 answers were measured/);
});

test('a rival named 3 times over 10 answers is enough for a verdict', () => {
  const s = standingOf(report([brand('Acme', 5, 10, true), brand('Rival', 3, 10)], 10));
  assert.strictEqual(s.verdict, 'LEADING');
});

test('the mention phrase matches the percentage below 10%', () => {
  assert.strictEqual(mentionPhrase(0.05), 'about 1 in 20 AI answers mention you.');
  assert.strictEqual(mentionPhrase(0.08), 'about 1 in 13 AI answers mention you.');
  assert.strictEqual(mentionPhrase(0.3), '3 in 10 AI answers mention you.');
  assert.strictEqual(mentionPhrase(0), 'no AI answer mentions you yet.');
});
