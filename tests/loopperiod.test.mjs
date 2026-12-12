// How far back an area loop looks: what each choice will fetch, worked out
// the same way the backend works it out, so the dialog can say so first.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MOST_FRAMES, everyFor, fromInput, minutesSaid, momentSaid, periodPlan, planSaid, toInput,
} from '../frontend/js/loopperiod.js';

const METEOSAT = { step: 10, newest: '2026-12-10T12:00:00Z', oldest: '2026-11-20T00:00:00Z' };

test('the spacing is every frame until that is too many, then thinned', () => {
  assert.equal(everyFor(48, 10), 10);
  assert.equal(everyFor(72, 10), 20);
  assert.equal(everyFor(168, 10), 60);
  assert.ok((336 * 60) / everyFor(336, 10) <= MOST_FRAMES);
  // Matches the backend: copernicus.every_for.
  assert.equal(everyFor(24, 10, 25), 30);
  assert.equal(everyFor(336, 10, 10), everyFor(336, 10));
  assert.equal(everyFor(48, 15), 15);
});

test('two days back from now is 288 frames, a week is 168', () => {
  const two = periodPlan({ hours: 48 }, METEOSAT);
  assert.equal(two.count, 288);
  assert.equal(two.to.toISOString(), '2026-12-10T12:00:00.000Z');
  const week = periodPlan({ hours: 168 }, METEOSAT);
  assert.deepEqual([week.count, week.every], [168, 60]);
});

test('it can end earlier, on the layer\'s own frames', () => {
  const plan = periodPlan({ hours: 6, end: '2026-12-01T09:07:00Z' }, METEOSAT);
  assert.equal(plan.to.toISOString(), '2026-12-01T09:00:00.000Z');
  assert.equal(plan.count, 36);
});

test('not before the archive starts, and cut where it does', () => {
  assert.ok(periodPlan({ hours: 6, end: '2026-10-01T00:00:00Z' }, METEOSAT).error);
  const cut = periodPlan({ hours: 48, end: '2026-11-20T06:00:00Z' }, METEOSAT);
  assert.equal(cut.count, 37);
  assert.ok(cut.clipped);
  assert.match(planSaid(cut), /starts where the archive does/);
});

test('days for a satellite that flies over', () => {
  const daily = { daily: true, newest: '2026-12-10T08:00:00Z', oldest: '2026-12-05T00:00:00Z' };
  const plan = periodPlan({ days: 14 }, daily);
  assert.equal(plan.count, 6);
  assert.match(planSaid(plan, true), /^6 days · 5 Dec 2026 → 10 Dec 2026/);
});

test('the summary line', () => {
  const said = planSaid(periodPlan({ hours: 168 }, METEOSAT));
  assert.match(said, /^168 frames · a frame every 1 h · 3 Dec 13:00 UTC → 10 Dec 12:00 UTC$/);
  assert.equal(planSaid(periodPlan({ hours: 6 }, {})), 'This product has no frames listed.');
});

test('times in and out of the date-and-time box are UTC', () => {
  assert.equal(toInput('2026-12-01T09:07:00Z'), '2026-12-01T09:07');
  assert.equal(fromInput('2026-12-01T09:07'), '2026-12-01T09:07:00Z');
  assert.equal(fromInput('2026-12-01'), '2026-12-01T00:00:00Z');
  assert.equal(fromInput(''), '');
  assert.equal(minutesSaid(90), '1 h 30 min');
  assert.equal(momentSaid('2026-12-01T09:07:00Z'), '1 Dec 09:07 UTC');
});
