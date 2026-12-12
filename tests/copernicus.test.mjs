// Tests for the live-satellite panel: which day it draws, and which products
// it offers.
//
// Run with:  node --test tests/copernicus.test.mjs
//
// Both of these are about a panel that had grown two problems at once. It
// opened on a week of passes composited into one picture -- which is of no
// particular day, on a layer whose whole point is that it is live -- and it
// listed every product EUMETSAT serves, which is forty buttons for the four
// anybody opens.

// Set BEFORE anything constructs a Date. Every time on the bar is the
// satellite's, in UTC, and a test that runs in UTC cannot tell a label that
// says so from one that happens to agree -- so this suite runs fourteen hours
// ahead, where the two disagree about what day it is.
process.env.TZ = 'Pacific/Kiritimati';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { PRELOAD, areaSpan, jumpFrame, clockLabel, dateLabel, frameIndex, framesPer, nextFrame,
         pickLayer, productsShown, stepFrame, warmOrder, wmsOptions, wmsTime }
  from '../frontend/js/copernicus.js';

// A week of whole days, as a satellite that flies over offers them.
const WEEK = ['2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17',
              '2026-09-18', '2026-09-19', '2026-09-20'].map((day) => ({
  label: day, at: day, time: `${day}T00:00:00Z/${day}T23:59:59Z` }));

// And four frames ten minutes apart, as one that stares does.
const DISC = ['17:30', '17:40', '17:50', '18:00'].map((hm) => ({
  label: hm, at: '2026-09-20', time: `2026-09-20T${hm}:00Z` }));

// ── Live, and staying live ─────────────────────────────────────

test('nothing chosen means the newest frame', () => {
  assert.equal(frameIndex(WEEK, null), WEEK.length - 1);
});

test('and it stays the newest when a fresher one arrives', () => {
  // The panel reloads itself every quarter of an hour, and Meteosat publishes
  // every ten minutes. Holding an index would pin the picture to whatever was
  // newest when the panel opened, so a tab left open quietly falls behind
  // while the button still reads live.
  const later = [...DISC, { label: '18:10', at: '2026-09-20',
                            time: '2026-09-20T18:10:00Z' }];
  assert.equal(DISC[frameIndex(DISC, null)].label, '18:00');
  assert.equal(later[frameIndex(later, null)].label, '18:10');
});

test('a frame scrubbed back to is the frame that is drawn', () => {
  assert.equal(WEEK[frameIndex(WEEK, 2)].label, '2026-09-16');
});

test('an index off either end lands on a real frame', () => {
  assert.equal(frameIndex(WEEK, -4), 0);
  assert.equal(frameIndex(WEEK, 99), WEEK.length - 1);
});

test('no frames at all is not an error', () => {
  assert.equal(frameIndex([], null), 0);
  assert.equal(frameIndex(undefined, 3), 0);
});

// ── Scrubbing ──────────────────────────────────────────────────

test('scrolling back walks a frame at a time', () => {
  assert.equal(stepFrame(WEEK, null, -1), WEEK.length - 2);
  assert.equal(stepFrame(WEEK, 3, -1), 2);
});

test('and stops at the oldest frame rather than running off it', () => {
  assert.equal(stepFrame(WEEK, 0, -1), 0);
});

test('scrolling forward off the end goes back to live, not to an index', () => {
  // This is the whole of what keeps it live. Landing on the last index would
  // look identical now and be a frame stale ten minutes later.
  assert.equal(stepFrame(WEEK, WEEK.length - 2, 1), null);
  assert.equal(stepFrame(WEEK, null, 1), null);
});

test('a layer with no frames cannot be scrubbed', () => {
  assert.equal(stepFrame([], null, -1), null);
});

// ── The loop ───────────────────────────────────────────────────

test('playing on past the last frame comes round to the first', () => {
  assert.equal(nextFrame(DISC, DISC.length - 1), 0);
  assert.equal(nextFrame(DISC, 0), 1);
});

test('and it never resolves to live', () => {
  // The one thing the loop must not do. Live is a moving target, so a loop
  // that landed on it would stop replaying the same few hours and start
  // following the clock -- drifting a frame later on every refresh.
  for (let at = 0; at < DISC.length; at += 1) {
    assert.notEqual(nextFrame(DISC, at), null, `from ${at}`);
  }
  assert.equal(nextFrame(DISC, null), 0);
});

test('a single frame is not a loop', () => {
  assert.equal(nextFrame([], null), null);
});

test('the hour dial steps an hour whatever the cadence is', () => {
  assert.equal(framesPer(60, 10), 6);
  assert.equal(framesPer(60, 15), 4);
  assert.equal(framesPer(60, 60), 1);
});

test('and never stands still', () => {
  // A cadence of a day would otherwise round an hour to zero frames, and the
  // button would be there doing nothing.
  assert.equal(framesPer(60, 1440), 1);
  assert.equal(framesPer(60, 0), 1);
  assert.equal(framesPer(60, undefined), 1);
});

// ── What the WMS is asked for ──────────────────────────────────

test('a day is asked for as the range that covers it', () => {
  // A bare date is midnight exactly on some servers, which is one instant --
  // and one instant from a polar orbiter is one orbit strip.
  assert.equal(wmsTime({ frames: WEEK }, 2),
               '2026-09-16T00:00:00Z/2026-09-16T23:59:59Z');
});

test('and an instant as an instant', () => {
  assert.equal(wmsTime({ frames: DISC }, 1), '2026-09-20T17:40:00Z');
});

test('live asks for the newest frame', () => {
  assert.equal(wmsTime({ frames: DISC }, null), '2026-09-20T18:00:00Z');
});

test('a layer with no frames keeps its own latest', () => {
  assert.equal(wmsTime({ frames: [], time_default: '2026-09-20T11:40:00Z' }, null),
               '2026-09-20T11:40:00Z');
});

test('and one with neither asks for no time at all', () => {
  assert.equal(wmsTime({ frames: [] }, null), null);
});

// ── What the bar reads ─────────────────────────────────────────

test('the date is the day the frame falls on', () => {
  assert.equal(dateLabel(DISC[0]), '20 Sept');
});

test('and it is read in UTC, not in whatever zone the reader is in', () => {
  // Every time on this bar is the satellite's. A browser far enough east
  // reading a UTC date as local shows the wrong day -- and this suite is set
  // to UTC+14 above so that the two genuinely differ here.
  assert.notEqual(Intl.DateTimeFormat().resolvedOptions().timeZone, 'UTC');
  assert.equal(dateLabel({ at: '2026-01-01' }), '1 Jan');
});

test('a missing date is blank rather than "Invalid Date"', () => {
  assert.equal(dateLabel(undefined), '');
  assert.equal(dateLabel({ at: '' }), '');
});

test('a satellite that stares reads a clock', () => {
  assert.equal(clockLabel({ animates: true }, DISC[3]), '18:00');
});

test('and one that flies over says so instead of reading 00:00', () => {
  // The frame is a whole day of passes. 00:00 is not when it passed over --
  // it is where the range this app asked for happens to start, which is a
  // number nobody can act on.
  assert.equal(clockLabel({ animates: false }, WEEK[0]), 'all day');
});

// ── The shortlist ──────────────────────────────────────────────

const LAYERS = [
  { id: 'a', everyday: true },
  { id: 'b', everyday: false },
  { id: 'c', everyday: true },
  { id: 'd', everyday: false },
];

test('only the everyday products are listed', () => {
  assert.deepEqual(productsShown(LAYERS, false, 'a').map((l) => l.id),
                   ['a', 'c']);
});

test('asking for all of them gives all of them', () => {
  assert.equal(productsShown(LAYERS, true, 'a').length, 4);
});

test('whatever is drawn is always listed, shortlisted or not', () => {
  // Otherwise choosing a product from the full list and then collapsing it
  // leaves the map drawing something with no button to press to get back to.
  assert.deepEqual(productsShown(LAYERS, false, 'd').map((l) => l.id),
                   ['a', 'c', 'd']);
});

test('a backend that says nothing about everyday shows everything', () => {
  // An older backend, or a cached one. Hiding every product because a field is
  // missing would be an empty panel with no way to tell why.
  const old = [{ id: 'x' }, { id: 'y' }];
  assert.equal(productsShown(old, false, null).length, 2);
});

test('no layers is not an error', () => {
  assert.deepEqual(productsShown(undefined, false, null), []);
});

// ── The panel itself ───────────────────────────────────────────

const SOURCE = readFileSync(
  new URL('../frontend/js/copernicus.js', import.meta.url), 'utf8');

test('the week composite is gone from the panel', () => {
  assert.equal(SOURCE.includes('Whole week'), false);
  assert.equal(SOURCE.includes('whole_week'), false);
});

test('the times can be scrolled', () => {
  // Asked for in as many words. Bound once on the bar rather than per render,
  // so it survives the bar being rebuilt on every frame of the loop.
  assert.match(SOURCE, /addEventListener\('wheel', onWheel/);
  assert.match(SOURCE, /function onWheel/);
});

test('and the wheel listener can actually stop the page scrolling', () => {
  // A wheel listener is passive by default in this position, and a passive
  // one calling preventDefault does nothing at all except warn.
  assert.match(SOURCE, /addEventListener\('wheel', onWheel, \{ passive: false \}\)/);
  const block = SOURCE.slice(SOURCE.indexOf('function onWheel'));
  assert.match(block.slice(0, 500), /e\.preventDefault\(\)/);
});

test('scrolling stops the loop rather than fighting it', () => {
  const block = SOURCE.slice(SOURCE.indexOf('function onWheel'));
  assert.match(block.slice(0, 500), /pause\(\)/);
});

test('scrubbing retimes the layer rather than rebuilding it', () => {
  // Seven rebuilds across a week flashes the map empty seven times.
  assert.match(SOURCE, /drawn\.setParams/);
});

test('the panel ends at its own width', () => {
  // Measured, not guessed: adding the date row made #copBody 273px of content
  // in a 204px panel, and every product button stretched with it, because a
  // grid column of width auto is as wide as its widest item and a range input
  // will not shrink on its own. minmax(0, 1fr) is the column refusing.
  //
  // A browser is what actually proves this, and the suite has none. What is
  // pinned here is the declaration, so the fix cannot be tidied away by
  // someone who has not seen what it was for.
  const css = readFileSync(
    new URL('../frontend/css/app.css', import.meta.url), 'utf8');
  const from = css.indexOf('.cop-body {');
  // Comments stripped first. The comment above the declaration explains it by
  // quoting it, so a match against the raw block passes with the declaration
  // deleted -- which is a test that reads the reason and calls it the rule.
  const block = css.slice(from, css.indexOf('}', from))
    .replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(block, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

// ── Eight hours in hand, and a video of them ───────────────────

test('the frames cover the eight hours that were asked for', () => {
  // Read off the backend's own constant through the source, because the
  // number is the feature: four hours is not eight.
  const py = readFileSync(
    new URL('../backend/copernicus.py', import.meta.url), 'utf8');
  const many = /^FRAMES_OFFERED = (\d+)$/m.exec(py);
  const step = /"mtg": (\d+)/.exec(py);
  assert.ok(many && step, 'both constants should be findable');
  assert.equal((Number(many[1]) * Number(step[1])) / 60, 8);
});

test('the tiles come through this app rather than from EUMETSAT', () => {
  // The load-bearing line for both features. Cross-origin tiles cannot be
  // cached here and taint every canvas they are drawn into, so a recorded
  // video would be unreadable and the picture export would break with it.
  const py = readFileSync(
    new URL('../backend/copernicus.py', import.meta.url), 'utf8');
  assert.match(py, /^TILES = "\/api\//m);
  assert.doesNotMatch(py, /"wms": mtg\.WMS/);
});

test('the frames are walked one at a time, not all at once', () => {
  // Forty-eight frames of a dozen tiles is six hundred requests. Fired
  // together they compete with the frame on screen and hammer a free service.
  const at = SOURCE.indexOf('async function warm()');
  assert.ok(at > 0);
  // To the end of the function rather than a fixed number of characters: a
  // comment added near the top of it once pushed the loop out of the window.
  const block = SOURCE.slice(at, SOURCE.indexOf('\n}\n', at));
  assert.match(block, /for \(const frame of warmOrder\(frames\)\)/);
  assert.match(block, /await oneFrame\(frame\)/);
});

test('and the walk can be stopped', () => {
  // It outlives a product change and a panel being switched off, so it has to
  // be interruptible or two walks run over each other.
  //
  // Both guards, counted. One of them is enough for a loose match and is not
  // enough for the feature: the walk has to notice a stop set while it was
  // waiting on a frame as well as one set before it started.
  const at = SOURCE.indexOf('async function warm()');
  const block = SOURCE.slice(at, at + 1100);
  assert.match(block, /if \(run\.stop \|\| !enabled\) break;/);
  assert.match(block, /if \(run\.stop\) break;/);
  assert.match(block, /if \(warming\) warming\.stop = true;/);
  assert.match(SOURCE, /function stopWarming\(\)/);
});

test('one frame that never answers does not stall the walk behind it', () => {
  const at = SOURCE.indexOf('function oneFrame');
  assert.match(SOURCE.slice(at, at + 900), /setTimeout\(finish, WARM_WAIT_MS\)/);
});

test('the walk reuses one hidden layer rather than one per frame', () => {
  // Measured: adding and removing a layer per frame leaves tiles in flight
  // whose layer has gone, and Leaflet then reaches for a map that is not
  // there -- twenty-four "_fadeAnimated of null" errors per walk.
  assert.match(SOURCE, /let oven = null;/);
  const at = SOURCE.indexOf('function oneFrame');
  const block = SOURCE.slice(at, SOURCE.indexOf('\n}\n', at));
  assert.match(block, /layer\.setParams\(\{ time: frame\.time \}\)/);
  assert.doesNotMatch(block, /addTo\(map\)/);
});

test('a frame is drawn into the video while its tiles are still on the page', () => {
  // A detached <img> still draws, but its bounding box collapses to nothing
  // and every tile lands in the top-left corner.
  const at = SOURCE.indexOf('function oneFrame');
  const block = SOURCE.slice(at, at + 1200);
  assert.ok(block.indexOf('done([') > 0);
  assert.ok(!/remove\(\)/.test(block), 'the layer must not be removed before the draw');
});

test('the recording is offered only where there is something to animate', () => {
  // A week of orbit strips played as a video is a slideshow of seven days.
  const at = SOURCE.indexOf('id: \'copRec\'');
  assert.ok(at > 0);
  assert.match(SOURCE.slice(at - 260, at), /layer\.animates/);
});

test('and it says so rather than failing where the browser cannot record', async () => {
  // Recording is the video editor's job now: MP4 through WebCodecs, else the
  // frames recorded as they play, else a plain error.
  const { readFileSync } = await import('node:fs');
  const editor = readFileSync(new URL('../frontend/js/videoeditor.js', import.meta.url), 'utf8');
  assert.match(editor, /if \(!window\.VideoEncoder \|\| !window\.VideoFrame\) return null/);
  assert.match(editor, /if \(!window\.MediaRecorder\) throw new Error\('this browser cannot make videos'\)/);
  assert.match(SOURCE, /openVideoEditor\(/);
});

test('the video does not draw the basemap', () => {
  // It comes from somebody else's tile server, and one cross-origin image
  // taints the canvas and makes the whole recording unreadable.
  const at = SOURCE.indexOf('async function filmFrame');
  const block = SOURCE.slice(at, at + 1400);
  assert.match(block, /drawFilmBorders/);
  assert.doesNotMatch(block, /basemap|tileLayer\(/);
});

test('every frame of the video is stamped with its own time', () => {
  // Without it the video is a loop of pictures with no way to say when any of
  // them was, which is the first question anybody asks of one.
  // The time now comes from the video template (filmtemplate.js), which is
  // handed every frame's index in turn -- so each one says its own moment, in
  // the panel beside the picture, along with where it falls in the span.
  const at = SOURCE.indexOf('async function startFilm');
  const block = SOURCE.slice(at, at + 3000);
  assert.match(block, /for \(const \[index, frame\] of frames\.entries\(\)\)/);
  assert.match(block, /drawTemplate\(ctx, \{ \.\.\.template, picture: shot, index \}\)/);
});

// ── Loading faster, newest first ───────────────────────────────
//
// Asked for: make the live satellites load faster, and load the latest ones
// first. Three things were in the way on this side.
//
// The walk fetched oldest first, so the eight-hour-old frame arrived before
// the present one. It started at the same moment as the layer on screen and
// queued its requests in front of it. And the two layers built their tile
// addresses with the parameters in a different order, so the browser never
// once found a fetched-ahead tile again -- every frame was downloaded twice.

const MEANWHILE = Array.from({ length: 6 }, (_, n) => ({
  label: `1${n}:00`, at: '2026-10-11', time: `2026-10-11T1${n}:00:00Z` }));

test('the walk fetches the newest frame first', () => {
  const order = warmOrder(MEANWHILE);
  assert.equal(order[0].time, '2026-10-11T15:00:00Z');
  assert.equal(order.at(-1).time, '2026-10-11T10:00:00Z');
});

test('and every frame, once', () => {
  const order = warmOrder(MEANWHILE);
  assert.equal(order.length, MEANWHILE.length);
  assert.deepEqual(new Set(order.map((f) => f.time)),
                   new Set(MEANWHILE.map((f) => f.time)));
});

test('without reordering the list the loop plays from', () => {
  // The scrubber and the loop index into this list. Reversed in place, the
  // newest frame would become index 0 and "live" would show the oldest.
  const before = MEANWHILE.map((f) => f.time);
  warmOrder(MEANWHILE);
  assert.deepEqual(MEANWHILE.map((f) => f.time), before);
});

test('nothing to walk is nothing, not an error', () => {
  assert.deepEqual(warmOrder([]), []);
  assert.deepEqual(warmOrder(undefined), []);
});

test('the loop still plays oldest to newest', () => {
  // Fetching order is not playing order. Time goes forwards.
  const at = SOURCE.indexOf('function play()');
  const block = SOURCE.slice(at, SOURCE.indexOf('\n}\n', at));
  assert.match(block, /frameAt = 0;/);
  assert.match(block, /frameAt = nextFrame\(on, frameAt\);/);
});

// Leaflet's own TileLayer options. Anything else handed to L.tileLayer.wms
// becomes a URL parameter, in the order it was handed over.
const LEAFLET_OWN = new Set(['pane', 'opacity', 'attribution', 'tileSize',
  'zIndex', 'bounds', 'minZoom', 'maxZoom', 'className', 'uppercase', 'crs']);
const inUrl = (opts) => Object.keys(opts).filter((k) => !LEAFLET_OWN.has(k));

test('the layer on screen and the one fetching ahead ask for the same address', () => {
  // The order is what matters: the browser cache matches an address
  // character for character, and "...&time=X&width=" is not
  // "...&width=...&time=X".
  const shown = wmsOptions('mtg_fd:rgb_truecolour', '2026-10-11T15:00:00Z',
    { opacity: 0.8, attribution: 'EUMETSAT' });
  const ahead = wmsOptions('mtg_fd:rgb_truecolour', '2026-10-11T15:00:00Z',
    { opacity: 0 });
  assert.deepEqual(inUrl(shown), inUrl(ahead));
  for (const key of inUrl(shown)) assert.equal(shown[key], ahead[key], key);
});

test('the time is always in it, even when there is no time to give', () => {
  // Left out when empty, it would be added later by a retime -- at the end
  // of the address instead of in its place, and the two layers would
  // disagree again.
  assert.ok(inUrl(wmsOptions('x', null)).includes('time'));
  assert.equal(wmsOptions('x', null).time, '');
  assert.equal(wmsOptions('x', undefined).time, '');
});

test('and it comes before anything Leaflet adds itself', () => {
  // Leaflet appends width, height and crs after the options it was given. A
  // time given afterwards lands behind them; given here it lands in front.
  const keys = inUrl(wmsOptions('x', 't'));
  assert.ok(keys.indexOf('time') > keys.indexOf('version'));
  assert.ok(!keys.includes('width') && !keys.includes('crs'));
});

test('both layers are built through it', () => {
  const show = SOURCE.slice(SOURCE.indexOf('function show()'));
  assert.match(show.slice(0, show.indexOf('\n}\n')),
    /L\.tileLayer\.wms\(tilesFor\(chosen\), wmsOptions\(chosen\.layer\.id, timeParam\(\)/);
  const oven = SOURCE.slice(SOURCE.indexOf('function heatOven('));
  assert.match(oven.slice(0, oven.indexOf('\n}\n')),
    /L\.tileLayer\.wms\(tilesFor\(chosen\), wmsOptions\(chosen\.layer\.id, time,/);
});

test('the fetch-ahead layer is born with a time, not given one afterwards', () => {
  assert.match(SOURCE, /const layer = heatOven\(frame\.time\);/);
});

test('and a layer just built for a frame is not retimed to the same frame', () => {
  // setParams redraws: every tile in flight is cancelled and asked for again.
  const at = SOURCE.indexOf('function oneFrame(');
  const block = SOURCE.slice(at, SOURCE.indexOf('\n}\n', at));
  assert.ok(block.indexOf('if (fresh) return;') > 0);
  assert.ok(block.indexOf('if (fresh) return;') < block.indexOf('layer.setParams('));
});

test('retiming keeps the time key, even empty', () => {
  const at = SOURCE.indexOf('function retime()');
  const block = SOURCE.slice(at, SOURCE.indexOf('\n}\n', at));
  assert.match(block, /drawn\.setParams\(\{ time: timeParam\(\) \?\? '' \}\)/);
});

test('the frame on screen arrives before the walk starts', () => {
  const at = SOURCE.indexOf('async function warm()');
  const block = SOURCE.slice(at, SOURCE.indexOf('\n}\n', at));
  assert.ok(block.indexOf('await onScreenLoaded();') > 0);
  assert.ok(block.indexOf('await onScreenLoaded();')
            < block.indexOf('for (const frame of warmOrder(frames))'));
});

test('but a slow tile on screen does not hold the walk back for ever', () => {
  const at = SOURCE.indexOf('function onScreenLoaded()');
  const block = SOURCE.slice(at, SOURCE.indexOf('\n}\n', at));
  assert.match(block, /setTimeout\(finish, ON_SCREEN_FIRST_MS\)/);
  // And a layer that has already finished does not wait at all.
  assert.match(block, /!layer\.isLoading\?\.\(\)/);
});

test('a refresh with nothing new does not rebuild the layer', () => {
  // Rebuilding blanks the map while the tiles come back. Every five minutes,
  // that would be the panel flickering by itself.
  const at = SOURCE.indexOf('async function load()');
  const block = SOURCE.slice(at, SOURCE.indexOf('\n}\n', at));
  assert.match(block, /drawn\.wmsParams\?\.layers === chosen\?\.layer\?\.id/);
  assert.match(block, /!== \(timeParam\(\) \?\? ''\)\) retime\(\);/);
});

test('the panel asks for the newest frame every five minutes', () => {
  assert.match(SOURCE, /const REFRESH_MS = 5 \* 60 \* 1000;/);
});

// ── The pinned product ────────────────────────────────────────

const offer = (...layers) => layers.map((layer) => ({ family: { key: 'mtg' }, layer }));

test('the map opens on the pinned product, not the first on the list', () => {
  const all = offer({ id: 'true', everyday: true }, { id: 'fire', everyday: true, pinned: true });
  assert.equal(pickLayer(all, null).layer.id, 'fire');
});

test('what somebody chose stays chosen across a refresh', () => {
  const all = offer({ id: 'true', everyday: true }, { id: 'fire', pinned: true });
  assert.equal(pickLayer(all, 'true').layer.id, 'true');
});

test('a choice that has gone falls back to the pinned one', () => {
  const all = offer({ id: 'true', everyday: true }, { id: 'fire', pinned: true });
  assert.equal(pickLayer(all, 'gone').layer.id, 'fire');
});

test('with nothing pinned it is the first everyday product, as before', () => {
  const all = offer({ id: 'odd', everyday: false }, { id: 'true', everyday: true });
  assert.equal(pickLayer(all, null).layer.id, 'true');
  assert.equal(pickLayer([], null), null);
});

test('the layer is switched on as the map loads', () => {
  assert.equal(PRELOAD, true);
});

test('every satellite offers an area loop, in hours or in days', () => {
  assert.equal(areaSpan({ animates: true }), 'up to 14 days');
  assert.equal(areaSpan({ animates: false }), 'up to 31 days');
});

test('Go to snaps a moment onto Meteosat\'s own frames, within what is held', () => {
  const layer = { animates: true, step_minutes: 10, newest: '2026-12-10T12:00:00Z',
    oldest: '2026-11-20T00:00:00Z' };
  assert.deepEqual(jumpFrame(layer, '2026-12-03T09:07:00Z'),
    { label: '09:00', at: '2026-12-03', time: '2026-12-03T09:00:00Z' });
  assert.equal(jumpFrame(layer, '2027-01-01T00:00:00Z').time, '2026-12-10T12:00:00Z');
  assert.equal(jumpFrame(layer, '2020-01-01T00:00:00Z').time, '2026-11-20T00:00:00Z');
  assert.equal(jumpFrame(layer, 'nonsense'), null);
  assert.equal(jumpFrame({}, '2026-12-03T09:07:00Z'), null);
});

test('Go to on a satellite that flies over is the whole day', () => {
  const layer = { animates: false, newest: '2026-12-10T12:00:00Z' };
  assert.equal(jumpFrame(layer, '2026-12-03T09:07:00Z').time,
    '2026-12-03T00:00:00Z/2026-12-03T23:59:59Z');
  assert.equal(jumpFrame(layer, '2026-12-03T09:07:00Z', true).time, '2026-12-03');
});
