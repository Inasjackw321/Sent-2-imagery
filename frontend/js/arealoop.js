// The history of a live satellite product over one place you mark out:
// Meteosat's frames over up to a fortnight, ending now or at any moment
// EUMETSAT still holds; or for a satellite that flies over once a day --
// Sentinel-3, Sentinel-5P, Metop -- up to a month of days. loopperiod.js asks
// how far back.
//
// The live layer's loop is the last eight hours over whatever is on screen.
// This answers the other question: a fire you want to watch start, spread and
// die down -- which is what the Fire Temperature RGB is for -- played as a
// loop over the box you drew, its heat charted frame by frame, and saved as a
// video or a still.
//
// One picture of the area per frame rather than map tiles: 288 small images
// for two days instead of tens of thousands of tiles. They come through this
// app's own proxy, which holds them once fetched and keeps them same-origin,
// so the canvas the video is recorded from is not tainted.

import { api } from './api.js';
import { choosePeriod } from './loopperiod.js';
import { el, savePicture, toast } from './ui.js';
import { openVideoEditor } from './videoeditor.js';
import {
  FILM_H, FILM_W, boundsOf, drawTemplate, loadBackdrop, loadLand, placeOf,
} from './filmtemplate.js';

// How many frames are asked for at once. Enough to keep the line busy, few
// enough not to queue in front of the live layer's own tiles -- and few
// enough that EUMETSAT, drawing older frames from its archive, answers each
// inside the timeout rather than all of them slowly.
export const AT_ONCE = 4;

// Frames that did not arrive are asked for again, this many more times,
// fewer at once, after a pause (see retryWait).
export const RETRY_ROUNDS = 3;
export const RETRY_AT_ONCE = 2;

// The picture's longest side, in pixels, and its shortest. Meteosat's fire
// channels are a couple of kilometres a pixel, so a pixel per half-kilometre
// of ground is already finer than what was measured; the ceiling keeps two
// days of frames to a few tens of megabytes.
export const MOST_PX = 768;
export const LEAST_PX = 256;

// Frames a second when playing and in the saved video.
export const SPEEDS = [1, 2, 4, 8, 12, 16];
const DEFAULT_SPEED = 8;
// A fortnight of days at eight a second is under two seconds of video.
const DAILY_SPEED = 2;

// The data credit EUMETSAT asks for, carried in every saved video.
const CREDIT = 'Contains modified Copernicus data · EUMETSAT View';

let map = null;
let loop = null;   // the one loop open at a time

export function initAreaLoop(leafletMap) {
  map = leafletMap;
  // Above the live layer it sits inside, below everything drawn on the map.
  map.createPane('arealoop').style.zIndex = 430;
  map.getPane('arealoop').style.pointerEvents = 'none';
}

// ── Pure pieces, tested in Node ────────────────────────────────

/** The picture size for an area, from its Web Mercator box and the ground it covers. */
export function areaSize([x0, y0, x1, y1], groundKm) {
  const wide = Math.abs(x1 - x0);
  const tall = Math.abs(y1 - y0);
  const longest = Math.min(MOST_PX, Math.max(LEAST_PX, Math.round(groundKm * 2)));
  return wide >= tall
    ? { width: longest, height: Math.max(16, Math.round(longest * tall / wide)) }
    : { width: Math.max(16, Math.round(longest * wide / tall)), height: longest };
}

/** The address of one frame of the area, through this app's WMS proxy. */
export function frameUrl(wms, layerId, box, size, time, format = 'image/jpeg') {
  const q = new URLSearchParams({
    service: 'WMS', request: 'GetMap', version: '1.3.0',
    layers: layerId, styles: '',
    // JPEG: a whole-area picture has no holes to be transparent, and it is
    // a tenth of the size of a PNG of the same frame.
    // PNG where the picture has gaps to see through (a day of orbit strips).
    format, transparent: format === 'image/png' ? 'true' : 'false',
    crs: 'EPSG:3857', bbox: box.map((v) => v.toFixed(1)).join(','),
    width: String(size.width), height: String(size.height),
    time,
  });
  return `${wms}?${q}`;
}

/** Newest first, so the latest picture of the place is on screen soonest. */
export function fetchOrder(count) {
  return Array.from({ length: count }, (_, i) => count - 1 - i);
}

/** "123 of 288" and what is missing, for the loading bar. */
export function progressSaid(done, missing, total) {
  const gap = missing ? ` · ${missing} not served` : '';
  return `${done + missing} of ${total}${gap}`;
}

/**
 * Why a frame did not arrive, in a few plain words, from the status and the
 * detail the proxy answered with.
 */
export const SLOW = 'EUMETSAT was too slow to answer';
export const UNREACHABLE = 'EUMETSAT could not be reached';
export const BUSY = 'EUMETSAT was busy';
export const DROPPED = 'the connection dropped';

export function plainReason(status, detail = '') {
  const d = String(detail ?? '');
  // The app's own pause after a run of failures says "could not be reached"
  // too: the whole loop waits that out rather than burning frames on it.
  if (/could not be reached/i.test(d)) return UNREACHABLE;
  if (/timed out|timeout/i.test(d) || status === 504) return SLOW;
  if (/rather than an image|out of range|invalid.*time|no data|blank/i.test(d)) {
    return NO_PICTURE;
  }
  if (/answered (429|503)/.test(d) || status === 429) return BUSY;
  if (/answered \d+/.test(d)) return `EUMETSAT refused (${d.match(/answered (\d+)/)[1]})`;
  if (status === 0 || !status) return DROPPED;
  return `the app answered ${status}`;
}

export const NO_PICTURE = 'EUMETSAT has no picture for that time';

/**
 * Whether a frame is a blank picture, which is what a WMS may send for a
 * moment it has nothing for instead of an error: one flat sheet of white,
 * the background a WMS fills with by default. Sampled.
 *
 * Not black, though it used to be. Meteosat's Fire Temperature picture is
 * made mostly of sunlight, so over cold ground on a winter night it is black
 * from edge to edge -- and every night frame of a loop was being thrown away
 * as "no picture", which is what the long gaps in the heat strip were.
 * Nor a picture with nothing drawn on it: a fire product that draws only the
 * fires it detected is transparent everywhere on a day with none, and that
 * is the answer, not a missing frame.
 */
export function isBlank(data) {
  if (!data?.length) return false;
  let lo = 255;
  let hi = 0;
  let seen = false;
  const stride = Math.max(4, Math.floor(data.length / 4 / 4000) * 4);
  for (let i = 0; i + 3 < data.length; i += stride) {
    if (data[i + 3] <= 8) continue;           // transparent: nothing drawn here
    seen = true;
    const v = (data[i] * 3 + data[i + 1] * 6 + data[i + 2]) / 10;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
    if (hi - lo > 3) return false;
  }
  return seen && lo >= 250;
}

/**
 * Another moment to ask for in place of a frame EUMETSAT has no picture for.
 *
 * A loop thinned to a frame every `every` minutes asks for one of the
 * layer's frames (every `base` minutes) in each slot. If that one is a gap
 * in the archive, a neighbour inside the same slot shows the same hour just
 * as well: one step earlier, then later, then two. A loop of every frame
 * has no such room, and the frame is skipped instead -- so null.
 */
export function substituteTime(slot, base, every, tries) {
  if (!slot || !base || !(every > base) || slot.includes('/')) return null;
  const room = Math.floor((every - 1) / (2 * base)) || (every > base ? 1 : 0);
  const offsets = [];
  for (let k = 1; k <= Math.max(1, room); k += 1) offsets.push(-k, k);
  const off = offsets[tries % offsets.length];
  const when = new Date(new Date(slot).getTime() + off * base * 60000);
  return Number.isNaN(when.getTime()) ? null : when.toISOString().replace('.000Z', 'Z');
}

/**
 * A frame asked for as a short window of time rather than one exact moment:
 * from half a slot before it to just under half a slot after. EUMETSAT
 * answers an exact moment only if a frame is stamped at exactly that
 * second; a frame stamped a little off the ten-minute grid, or one whose
 * record is a start and an end, is found by a window and missed by an
 * instant. Its own frames for a day are asked for this way already.
 */
export function windowAround(slot, minutes) {
  if (!slot || slot.includes('/') || !(minutes > 0)) return null;
  const at = new Date(slot).getTime();
  if (Number.isNaN(at)) return null;
  const half = (minutes * 60000) / 2;
  const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
  return `${iso(at - half)}/${iso(at + half - 1000)}`;
}

// After this many frames in a row that EUMETSAT had no picture for at their
// exact moment, the rest of the loop is asked for in windows straight away.
export const WINDOW_AFTER = 4;

/**
 * Each frame's state, for the strip: 'heat' (hot spots), 'none' (in hand,
 * no hot spots), 'missing' (did not arrive) or 'waiting' (not asked yet).
 */
export function frameStates(frames) {
  return (frames ?? []).map((f) => {
    if (f?.failed) return 'missing';
    if (!f?.img && !f?.spots) return 'waiting';
    return f.spots?.length ? 'heat' : 'none';
  });
}

/** What hovering over one frame of the strip says. */
export function stripSaid(frame) {
  if (!frame) return '';
  const when = frameSaid(frame);
  if (frame.failed) return `${when} · not fetched: ${frame.why ?? 'not served'}`;
  if (!frame.img) return `${when} · still fetching`;
  const n = frame.spots?.length ?? 0;
  const swap = frame.slot && frame.slot !== frame.time ? ' (nearest frame EUMETSAT has)' : '';
  return `${when}${swap} · ${n ? `${n} hot spot${n === 1 ? '' : 's'}` : 'no hot spots'}`;
}

/** The commonest reason among the frames that did not arrive, with how many. */
export function missingSaid(frames) {
  const counts = new Map();
  for (const f of frames ?? []) {
    if (f?.failed) counts.set(f.why ?? 'not served', (counts.get(f.why ?? 'not served') ?? 0) + 1);
  }
  if (!counts.size) return '';
  const [why, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  return `${total} not fetched${n === total ? ` — ${why}` : ` — mostly: ${why}`}`;
}

/**
 * How long to wait before asking again. A slow or unreachable EUMETSAT makes
 * this app refuse every frame for twenty seconds (copernicus.TILE_SULK_SECONDS),
 * so asking sooner than that would only be refused again.
 */
export function retryWait(frames, round = 0) {
  const slow = (frames ?? []).some((f) => f?.failed && transient(f.why));
  return slow ? 21000 : 1500 * (round + 1);
}

/** Whether a failure is EUMETSAT having a bad moment, worth waiting out. */
export function transient(why) {
  return [SLOW, UNREACHABLE, BUSY, DROPPED].includes(why);
}

// How many times one frame is asked for, waiting a little longer each time,
// before it is counted as missing. Unreachable waits out the app's own
// twenty-second pause (copernicus.TILE_SULK_SECONDS), and the whole loop
// waits with it: every other frame asked for in that time would only be
// refused too.
export const INLINE_TRIES = 3;
export function backoffMs(attempt, why) {
  if (why === UNREACHABLE) return 21000;
  return [3000, 8000, 15000][Math.min(attempt, 2)];
}

// After this many frames in a row arrive, one more is asked for at once
// again, back up to the most. A failure takes one away.
export const RECOVER_AFTER = 8;

/** Lanes after an outcome: one fewer on trouble, one more after a good run. */
export function lanesAfter(lanes, most, ok, run) {
  if (!ok) return Math.max(1, lanes - 1);
  return run >= RECOVER_AFTER ? Math.min(most, lanes + 1) : lanes;
}

/** The next frame to show that actually arrived, wrapping round. -1 if none has. */
export function nextHeld(frames, at, step = 1) {
  const n = frames.length;
  for (let k = 1; k <= n; k += 1) {
    const i = (((at + step * k) % n) + n) % n;
    if (frames[i].img) return i;
  }
  return -1;
}

// ── Heat contrast ──────────────────────────────────────────────
//
// In the Fire Temperature RGB a fire is a few red-to-white pixels in a
// picture that is otherwise mostly dark, and at the scale of a box over a
// region a small fire is easy to miss. So the hottest pixels are pushed apart
// from everything else: the scene is dimmed, and whatever is clearly hotter
// than the rest of its own frame is redrawn on a flame scale -- red, then
// yellow, then white as it gets hotter -- the same order the RGB itself uses
// for fire intensity, only louder.
//
// "Hotter than the ground around it", and not a fixed level, because the red
// channel is the 3.8 micron brightness temperature and the whole scene moves
// with the day: sunlit desert at noon is warmer than a fire at night. A fixed
// threshold would light up every afternoon.
//
// And around it, not across the whole box. It used to be judged against the
// box's own 97th percentile, which made the answer depend on what else the
// box held: drawn a little wider over warm ground, that percentile rose past
// the fire, and the fire vanished from a picture of the same moment. Each
// pixel is now compared with the average of the ground within LOCAL_KM of it
// -- a fire is a few pixels hotter than its surroundings, a warm landscape is
// warm all the way across -- and that neighbourhood is measured in
// kilometres, so a small box and a large one judge the same fire alike.

// How far above the surrounding ground a pixel must be before it counts, and
// over how many levels it goes from first glow to full white.
export const HEAT_MARGIN = 25;
export const HEAT_SPAN = 60;
// How dark the rest of the picture goes, so the heat stands out against it.
export const HEAT_DIM = 0.5;
// The neighbourhood a pixel is compared with: this far each way.
export const LOCAL_KM = 20;
const LEAST_RADIUS = 4;
const MOST_RADIUS = 96;

/** The neighbourhood radius in pixels, for a picture at `pxPerKm`. */
export function localRadius(pxPerKm) {
  const r = Math.round(LOCAL_KM * (pxPerKm > 0 ? pxPerKm : 1));
  return Math.min(MOST_RADIUS, Math.max(LEAST_RADIUS, r));
}

// Where the ground round a pixel varies a lot -- the edge between warm land
// and cold sea, say -- an average says little, and the warm side of the edge
// sits well above it without being anything. So a pixel must also stand this
// many spreads (standard deviations) above its surroundings. A fire on even
// ground clears it easily; one side of a coastline does not.
export const HEAT_SIGMA = 2;
// But never more than this far above the mean: a big fire raises the spread
// of its own surroundings, and uncapped it would hide itself. A coast's warm
// side (land 140 levels over sea) still stays under it.
export const HEAT_SPREAD_CAP = 90;

/**
 * The mean of the red channel over a (2r+1)-pixel square round every pixel,
 * clipped at the edges, and its spread. One pass to sum, one to read: the
 * same cost for any radius.
 */
export function localStats(data, width, height, radius) {
  const w1 = width + 1;
  const sums = new Float64Array(w1 * (height + 1));
  const squares = new Float64Array(w1 * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let row = 0;
    let rowSq = 0;
    for (let x = 0; x < width; x += 1) {
      const v = data[(y * width + x) * 4];
      row += v;
      rowSq += v * v;
      sums[(y + 1) * w1 + x + 1] = sums[y * w1 + x + 1] + row;
      squares[(y + 1) * w1 + x + 1] = squares[y * w1 + x + 1] + rowSq;
    }
  }
  const mean = new Float32Array(width * height);
  const spread = new Float32Array(width * height);
  const box = (table, x0, y0, x1, y1) => table[y1 * w1 + x1] - table[y0 * w1 + x1]
    - table[y1 * w1 + x0] + table[y0 * w1 + x0];
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const n = (y1 - y0) * (x1 - x0);
      const m = box(sums, x0, y0, x1, y1) / n;
      mean[y * width + x] = m;
      spread[y * width + x] = Math.sqrt(Math.max(0, box(squares, x0, y0, x1, y1) / n - m * m));
    }
  }
  return { mean, spread };
}

/** Just the mean: see localStats. */
export function localRed(data, width, height, radius) {
  return localStats(data, width, height, radius).mean;
}

/** The red level a pixel must reach to count as heat, given its surroundings. */
function heatFloor(mean, spread) {
  return mean + Math.max(HEAT_MARGIN, Math.min(HEAT_SPREAD_CAP, HEAT_SIGMA * spread));
}

/** 0 to 1 across [lo, hi], eased at both ends. */
function smooth(lo, hi, x) {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
}

/** The flame scale: red, then yellow, then white, for 0 to 1. */
export function flame(h) {
  if (h < 0.5) {
    const t = h / 0.5;
    return [230 + 25 * t, 60 + 160 * t, 30 * t];
  }
  const t = (h - 0.5) / 0.5;
  return [255, 220 + 35 * t, 30 + 205 * t];
}

/**
 * Push a frame's hot pixels apart from the rest, in place, on the RGBA bytes
 * of a `width` x `height` picture, each judged against the ground within
 * `radius` pixels of it. Returns how many pixels counted as heat.
 */
export function heatContrast(data, width, height, radius = LEAST_RADIUS) {
  const { mean, spread } = localStats(data, width, height, radius);
  let hot = 0;
  for (let p = 0; p < width * height; p += 1) {
    const i = p * 4;
    const lo = Math.min(254, heatFloor(mean[p], spread[p]));
    const h = smooth(lo, Math.min(255, Math.max(lo + 1, lo + HEAT_SPAN)), data[i]);
    if (h <= 0) {
      data[i] *= HEAT_DIM;
      data[i + 1] *= HEAT_DIM;
      data[i + 2] *= HEAT_DIM;
      continue;
    }
    hot += 1;
    // Even a faint fire is drawn clearly: most of the way to the flame
    // colour by the time it is a third of the way up the scale.
    const a = Math.min(1, h * 2.5);
    const [r, g, b] = flame(h);
    data[i] = data[i] * HEAT_DIM * (1 - a) + r * a;
    data[i + 1] = data[i + 1] * HEAT_DIM * (1 - a) + g * a;
    data[i + 2] = data[i + 2] * HEAT_DIM * (1 - a) + b * a;
  }
  return { hot, radius };
}

/** The share of a frame's pixels with anything drawn on them (not transparent). */
export function drawnShare(data) {
  let drawn = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 8) drawn += 1;
  return data.length ? drawn / (data.length / 4) : 0;
}

/** Why a loop whose every frame came back empty is empty. */
export function emptySaid(title, frames, daily) {
  const span = daily ? `${frames} days` : `${frames} frames`;
  if (/fire|frp|hotspot/i.test(String(title ?? ''))) {
    return `${title} draws only the pixels where the satellite detected a fire, `
      + `and it found none in this box over these ${span}. An empty box here means `
      + 'no fires were seen, not a broken layer. Draw a larger box, or try the '
      + 'Meteosat Fire Temperature product, which shows heat every ten minutes.';
  }
  return `${title} has nothing over this box in these ${span}: the satellite's `
    + 'passes or the product\'s coverage miss it. Try a larger box or another product.';
}

// ── Thermal view ───────────────────────────────────────────────
//
// The Fire Temperature RGB's red channel is Meteosat's 3.8 micron channel:
// the one fires show up in, because a fire radiates far more at 3.8 microns
// than the ground around it. Drawn on its own, on a blue-to-yellow scale --
// navy for cold, through crimson and red to orange, yellow and white for the
// hottest -- it reads as a heat map: cold sea and cloud blue, warm ground red
// and orange, a fire a yellow-white point.
//
// The scale is fixed, the same for every frame and every box, so a loop does
// not flicker as its brightest pixel changes and two pictures can be
// compared. Hot spots -- pixels well above the ground around them, by the
// same rule heat contrast uses -- are ringed in white and counted.

export const VIEWS = [['thermal', '🌡 Thermal'], ['contrast', '🔥 Heat contrast'],
  ['picture', 'Picture']];

export const THERMAL_STOPS = [
  [0, [6, 6, 60]], [0.22, [20, 20, 130]], [0.42, [100, 20, 120]],
  [0.58, [200, 35, 45]], [0.74, [250, 115, 20]], [0.88, [255, 205, 40]],
  [1, [255, 255, 225]],
];

/** The thermal scale's colour for 0 (coldest) to 1 (hottest). */
export function thermalColour(t) {
  const x = Math.min(1, Math.max(0, t));
  for (let k = 1; k < THERMAL_STOPS.length; k += 1) {
    const [hi, top] = THERMAL_STOPS[k];
    if (x <= hi) {
      const [lo, bottom] = THERMAL_STOPS[k - 1];
      const f = (x - lo) / (hi - lo);
      return bottom.map((c, i) => Math.round(c + (top[i] - c) * f));
    }
  }
  return THERMAL_STOPS[THERMAL_STOPS.length - 1][1];
}

const THERMAL_LUT = Array.from({ length: 256 }, (_, v) => thermalColour(v / 255));

/** Redraw RGBA bytes as a heat map of their red channel, in place. */
export function thermalMap(data) {
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    const [r, g, b] = THERMAL_LUT[data[i]];
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
  }
}

// At most this many spots ringed per frame: past it, it is warm ground.
export const MOST_SPOTS = 25;

/**
 * The hot spots in a frame: pixels well above the ground within `radius`
 * pixels (see heatFloor), with red leading (sunlit cloud is
 * brighter in the short-wave channels), joined into patches. Positions are
 * fractions of the width and height of the hottest pixel. Hottest first.
 */
export function hotSpots(data, width, height, radius = LEAST_RADIUS) {
  const { mean: around, spread } = localStats(data, width, height, radius);
  const n = width * height;
  const hot = new Uint8Array(n);
  let total = 0;
  for (let p = 0; p < n; p += 1) {
    const i = p * 4;
    if (data[i + 3] > 8 && data[i] >= data[i + 1]
        && data[i] >= heatFloor(around[p], spread[p])) {
      hot[p] = 1;
      total += 1;
    }
  }
  // Hot across a fifth of the frame is a warm landscape, not fires.
  if (total > n * 0.2) return [];
  const spots = [];
  const stack = [];
  for (let start = 0; start < n; start += 1) {
    if (!hot[start]) continue;
    hot[start] = 0;
    stack.push(start);
    let pixels = 0; let peak = -1; let px = 0; let py = 0; let above = 0;
    while (stack.length) {
      const p = stack.pop();
      const x = p % width;
      const y = (p - x) / width;
      pixels += 1;
      const red = data[p * 4];
      if (red > peak) { peak = red; px = x; py = y; above = red - around[p]; }
      if (x > 0 && hot[p - 1]) { hot[p - 1] = 0; stack.push(p - 1); }
      if (x < width - 1 && hot[p + 1]) { hot[p + 1] = 0; stack.push(p + 1); }
      if (y > 0 && hot[p - width]) { hot[p - width] = 0; stack.push(p - width); }
      if (y < height - 1 && hot[p + width]) { hot[p + width] = 0; stack.push(p + width); }
    }
    spots.push({ x: (px + 0.5) / width, y: (py + 0.5) / height, pixels, peak,
      above: Math.round(above) });
  }
  spots.sort((a, b) => b.peak - a.peak || b.pixels - a.pixels);
  return spots.slice(0, MOST_SPOTS);
}

/** "3 hot spots", for the bar. */
export function spotsSaid(spots) {
  if (!spots) return '';
  if (!spots.length) return 'No hot spots';
  return `🔥 ${spots.length} hot spot${spots.length === 1 ? '' : 's'}`;
}

/** How many hours a run of frames covers, first to last. */
export function spanHours(frames) {
  if (!frames?.length) return 0;
  const ms = new Date(frames[frames.length - 1].time) - new Date(frames[0].time);
  return Math.round(ms / 3600000);
}

/** What the saved video is called. */
export function filmName(layerId, frames) {
  const from = frames[0]?.time?.slice(0, 16).replace(/[:T-]/g, '') ?? '';
  const to = frames[frames.length - 1]?.time?.slice(0, 16).replace(/[:T-]/g, '') ?? '';
  return `${(layerId ?? 'meteosat').split(':').pop()}_area_${from}-${to}_kaldockhi`;
}

/** "6 Nov 14:30 UTC" for a frame. */
export function frameSaid(frame) {
  if (!frame?.time) return '';
  // A whole-day frame is a range, "start/end", which is not a date on its own.
  const d = new Date(frame.time.split('/')[0]);
  const day = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  // A whole day of passes has no clock time of its own.
  // So has a plain date, which is how NASA names its days.
  if (frame.time.includes('/') || frame.time.length === 10) return `${day} · whole day`;
  return `${day} ${frame.time.slice(11, 16)} UTC`;
}

/**
 * Whether a product is a fire-heat picture, so the Thermal view starts on for
 * it: Meteosat's Fire Temperature RGB, a fire radiative power product. Not a
 * product that already draws a measurement on its own colour scale -- a
 * land surface temperature map recoloured by its red channel would be
 * nonsense -- nor NASA's fire detections, which are coloured dots.
 */
export function isHeat(title) {
  const t = String(title ?? '');
  if (/land surface|surface temp|thermal anomal|carbon|anomalies/i.test(t)) return false;
  return /fire temp|firetemp|fire_temp|frp|fire radiative|hotspot/i.test(t);
}

/** "Last 48 hours" or "Last 14 days", from the plan the backend sent. */
export function spanSaid(plan) {
  const span = plan?.span || 'last 48 hours';
  return span.charAt(0).toUpperCase() + span.slice(1);
}

/** The short tag at the start of the loop bar: "48 h · area", "7 d · area". */
export function tagSaid(frames, daily) {
  if (!frames?.length) return 'area';
  if (daily) return `${frames.length} d · area`;
  const h = spanHours(frames);
  return h >= 72 ? `${Math.round(h / 24)} d · area` : `${h} h · area`;
}

/**
 * How much heat each frame holds, for the strip under the scrubber: the
 * hot-spot pixels added up, or null for a frame not in hand yet.
 */
export function heatTrace(frames) {
  return (frames ?? []).map((f) => (f?.spots
    ? f.spots.reduce((sum, s) => sum + (s.pixels || 1), 0) : null));
}

/** "First hot spot 9 Dec 03:20 UTC · most at 12 Dec 14:00 UTC", or why not. */
export function heatSaid(frames) {
  const trace = heatTrace(frames);
  const first = trace.findIndex((v) => v > 0);
  if (first < 0) {
    return trace.some((v) => v != null) ? 'No hot spots in the frames so far' : '';
  }
  let most = first;
  trace.forEach((v, i) => { if (v > (trace[most] ?? 0)) most = i; });
  const hot = trace.filter((v) => v > 0).length;
  return `First hot spot ${frameSaid(frames[first])} · most at ${frameSaid(frames[most])}`
    + ` · hot in ${hot} of ${trace.filter((v) => v != null).length} frames`;
}

/** The frame a click at `fraction` (0-1) across the heat strip means. */
export function frameAtFraction(count, fraction) {
  if (!count) return -1;
  return Math.min(count - 1, Math.max(0, Math.floor(fraction * count)));
}

/** What a key does to an open loop, or null for a key it ignores. */
export function keyAction(key, shift = false) {
  switch (key) {
    case ' ': case 'k': return 'toggle';
    case 'ArrowLeft': case ',': return shift ? 'back10' : 'back';
    case 'ArrowRight': case '.': return shift ? 'on10' : 'on';
    case 'Home': return 'first';
    case 'End': return 'last';
    case 'Escape': return 'close';
    default: return null;
  }
}

// ── Loading ────────────────────────────────────────────────────

// The geostationary satellites here, and the longitude each sits over. Each
// sees about 65° either side of that before the Earth curves away -- past it
// the picture is the edge of the disc smeared flat, and then nothing.
export const GEOSTATIONARY = [
  { name: 'Meteosat', lon: 0, words: /meteosat|\bmtg\b|\bmsg\b|mtg_|msg_|fci|seviri/i },
  { name: 'GOES-East', lon: -75.2, words: /goes[-_ ]?east/i },
  { name: 'GOES-West', lon: -137.2, words: /goes[-_ ]?west/i },
];
export const SEES_DEGREES = 65;

/** How far a longitude is from a satellite's, round the world either way. */
function lonApart(a, b) {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

/**
 * Why a geostationary product cannot show this place, naming the satellite
 * that can -- or '' if it can, or if it is not a geostationary product.
 */
export function outOfSight(layer, lon, lat = 0) {
  const said = `${layer?.id ?? ''} ${layer?.title ?? ''} ${layer?.full_title ?? ''}`;
  const sat = GEOSTATIONARY.find((g) => g.words.test(said));
  if (!sat) return '';
  if (lonApart(lon, sat.lon) <= SEES_DEGREES && Math.abs(lat) <= 75) return '';
  const better = GEOSTATIONARY
    .filter((g) => g !== sat && lonApart(lon, g.lon) <= SEES_DEGREES)
    .sort((a, b) => lonApart(lon, a.lon) - lonApart(lon, b.lon))[0];
  const where = sat.lon === 0 ? '0°' : `${Math.abs(sat.lon)}°W`;
  return `${sat.name} sits over ${where} and cannot see this far round the Earth`
    + (better ? ` — use ${better.name} in the live panel for this area.`
      : ' — none of the satellites here look this way.');
}

/**
 * Ask how far back to look over `bounds`, then fetch and play it. `layer` is
 * the live panel's layer entry: its id, title, cadence and how far back it is
 * held. Resolves false if the choice was cancelled.
 */
export async function askAndStartAreaLoop({ layer, bounds, last = null }) {
  const centre = bounds.getCenter();
  const blind = outOfSight(layer, centre.lng, centre.lat);
  if (blind) {
    toast(blind, 'warn');
    return false;
  }
  const info = {
    title: layer.title, step: layer.step_minutes ?? 10, newest: layer.newest,
    oldest: layer.oldest, daily: Boolean(layer.spans_days ?? !layer.animates),
  };
  const period = await choosePeriod(info, last);
  if (!period) return false;
  await startAreaLoop({ layerId: layer.id, title: layer.title, bounds, period, layer });
  return true;
}

/**
 * Fetch every frame of `layer` over `bounds` for `period` -- {hours, days,
 * end, every}, the last 48 hours if not given -- and play it. Replaces any
 * loop already open.
 */
export async function startAreaLoop({
  layerId, title, bounds, hours = 48, period = null, layer = null,
}) {
  closeLoop();
  const asked = { hours, days: 14, end: '', every: 0, ...(period ?? {}) };
  const sw = L.CRS.EPSG3857.project(bounds.getSouthWest());
  const ne = L.CRS.EPSG3857.project(bounds.getNorthEast());
  const box = [sw.x, sw.y, ne.x, ne.y];
  const groundKm = map.distance(bounds.getSouthWest(), bounds.getSouthEast()) / 1000;
  const size = areaSize(box, Math.max(groundKm,
    map.distance(bounds.getSouthWest(), bounds.getNorthWest()) / 1000));
  // Pixels per kilometre of ground, so heat contrast's neighbourhood is the
  // same stretch of ground whatever size of box was drawn.
  const pxPerKm = size.width / Math.max(groundKm, 0.001);

  const abort = new AbortController();
  loop = {
    layerId, title, bounds, box, size, pxPerKm, abort, frames: [], at: -1, asked, layer,
    done: 0, missing: 0, playing: null, speed: DEFAULT_SPEED, filming: null,
    // On from the start for a heat product, where the hottest pixels are the
    // point; off for anything else, whose colours it would only distort.
    // How the frames are drawn: 'thermal' (the heat on a blue-to-yellow
    // scale, hot spots ringed), 'contrast' (the picture dimmed, the hottest
    // pixels red to white) or 'picture' (as EUMETSAT drew it). Thermal for a
    // heat product, where finding the fire is the point.
    view: isHeat(title) ? 'thermal' : 'picture',
    daily: false, span: '', format: 'image/jpeg',
    outline: L.rectangle(bounds, {
      color: '#ffb74d', weight: 1.5, fill: false, dashArray: '4 4', interactive: false,
    }).addTo(map),
    overlay: null,
  };
  const mine = loop;
  // The live layer hides its own fire marks while a loop is open: two sets,
  // for two different moments, over the same ground would contradict.
  window.dispatchEvent(new Event('arealoop'));
  buildLoader();

  let plan;
  try {
    plan = await api.copernicusHistory(layerId, asked);
  } catch (err) {
    toast(`Could not list the frames: ${err.message}`, 'err');
    closeLoop();
    return;
  }
  if (loop !== mine) return;
  mine.frames = plan.frames.map((f) => ({
    ...f, slot: f.time, tries: 0, url: null, img: null, failed: false,
  }));
  mine.wms = plan.wms;
  mine.title = plan.title || title;
  mine.view = isHeat(mine.title) ? 'thermal' : 'picture';
  mine.daily = Boolean(plan.daily);
  mine.span = spanSaid(plan);
  mine.format = plan.format || 'image/jpeg';
  // The layer's own cadence and the loop's, so a gap in EUMETSAT's archive
  // can be filled from a neighbouring frame in the same slot.
  mine.base = plan.daily ? 0 : (plan.step_minutes ?? 10);
  mine.every = plan.daily ? 0 : (plan.every_minutes ?? mine.base);
  if (mine.daily) mine.speed = DAILY_SPEED;
  if (!mine.frames.length) {
    toast('No frames of that product are held for that period.', 'err');
    closeLoop();
    return;
  }
  buildLoader();
  buildBar();

  mine.fetching = true;
  await fetchAll(mine, fetchOrder(mine.frames.length), AT_ONCE);
  // Then again for whatever did not arrive: an archive frame EUMETSAT was
  // slow to draw is usually there on a second ask.
  await retryMissing(mine);
  if (loop !== mine) return;
  mine.fetching = false;
  hideLoader();
  const held = mine.done;
  // Every frame arrived and every one is empty: say why, rather than leave a
  // box of nothing that looks like a broken layer.
  const empty = held > 0 && mine.frames.every((f) => !f.img || f.drawn === 0);
  if (empty) {
    toast(emptySaid(mine.title, held, mine.daily), 'warn');
  } else {
    toast(`${held} of ${mine.frames.length} frames over your area`
      + `${mine.missing ? ` — ${missingSaid(mine.frames)}. ↻ on the bar asks again` : ''}. `
      + 'Press play, or save it as a video.', held ? (mine.missing ? 'warn' : 'ok') : 'err');
  }
  buildBar();
}

/** Fetch these frames, `atOnce` at a time. */
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Fetch these frames, up to `atOnce` at a time -- fewer while EUMETSAT is
 * struggling (see lanesAfter): a worker above the current number of lanes
 * waits its turn instead of adding to the pile.
 */
async function fetchAll(mine, order, atOnce) {
  let next = 0;
  mine.most = atOnce;
  mine.lanes = Math.min(mine.lanes || atOnce, atOnce);
  mine.run = 0;
  const worker = async (lane) => {
    while (next < order.length && loop === mine) {
      if (lane >= mine.lanes) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(400);
        continue;
      }
      const i = order[next];
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      await fetchFrame(mine, i);
    }
  };
  await Promise.all(Array.from({ length: atOnce }, (_, lane) => worker(lane)));
}

/** Wait while the whole loop is holding off EUMETSAT, saying so. */
async function waitHold(mine) {
  while (loop === mine && Date.now() < (mine.holdUntil ?? 0)) {
    const left = Math.ceil((mine.holdUntil - Date.now()) / 1000);
    mine.holding = `${UNREACHABLE} — carrying on in ${left} s`;
    updateLoader();
    // eslint-disable-next-line no-await-in-loop
    await sleep(Math.min(1000, mine.holdUntil - Date.now()));
  }
  if (mine.holding) { mine.holding = ''; updateLoader(); }
}

/** Ask again for the frames that did not arrive, a few rounds, fewer at once. */
async function retryMissing(mine, rounds = RETRY_ROUNDS) {
  for (let round = 0; round < rounds && loop === mine; round += 1) {
    const again = mine.frames.map((f, i) => (f.failed ? i : -1)).filter((i) => i >= 0);
    if (!again.length) return;
    const wait = retryWait(mine.frames, round);
    mine.retrying = `Asking again for ${again.length} frame${again.length === 1 ? '' : 's'}`
      + ` (${missingSaid(mine.frames).replace(/^\d+ not fetched — /, '')})`;
    updateLoader();
    // eslint-disable-next-line no-await-in-loop
    await new Promise((done) => setTimeout(done, wait));
    if (loop !== mine) return;
    for (const i of again) {
      const frame = mine.frames[i];
      frame.failed = false;
      mine.missing -= 1;
      frame.tries = (frame.tries ?? 0) + 1;
      // A gap in the archive: ask for the nearest frame it has in the same
      // slot. Anything else: the same moment again.
      const slot = frame.slot ?? frame.time;
      // No picture at that moment: a window around it, then (in a thinned
      // loop) the neighbouring frames in the same slot, each as a window.
      const near = frame.why === NO_PICTURE && frame.tries > 1
        ? substituteTime(slot, mine.base, mine.every, frame.tries - 2) : null;
      frame.time = near ?? slot;
      frame.ask = frame.why === NO_PICTURE && !mine.daily
        ? windowAround(frame.time, mine.base) : null;
    }
    updateLoader();
    // Newest first, as the first pass.
    // eslint-disable-next-line no-await-in-loop
    await fetchAll(mine, [...again].reverse(), RETRY_AT_ONCE);
  }
  mine.retrying = '';
}

/** The ↻ button: one more go at the frames still missing. */
async function retryNow() {
  if (!loop || loop.fetching || !loop.missing) return;
  const mine = loop;
  mine.fetching = true;
  buildLoader();
  refreshBar();
  await retryMissing(mine, 1);
  if (loop !== mine) return;
  mine.fetching = false;
  hideLoader();
  toast(mine.missing ? `Still missing ${missingSaid(mine.frames)}.`
    : 'Every frame is in hand now.', mine.missing ? 'warn' : 'ok');
  refreshBar();
}

/**
 * One frame: asked for, and asked again a few times if EUMETSAT is having a
 * bad moment, before it is counted as missing.
 */
async function fetchFrame(mine, i) {
  const frame = mine.frames[i];
  for (let attempt = 0; loop === mine; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    await waitHold(mine);
    if (loop !== mine) return;
    try {
      // eslint-disable-next-line no-await-in-loop
      await attemptFrame(mine, i);
      mine.blankRun = 0;
      mine.run = (mine.run ?? 0) + 1;
      mine.lanes = lanesAfter(mine.lanes, mine.most ?? AT_ONCE, true, mine.run);
      if (mine.run >= RECOVER_AFTER) mine.run = 0;
      break;
    } catch (err) {
      if (err.name === 'AbortError' || loop !== mine) return;
      const why = err.why ?? plainReason(0);
      if (transient(why)) {
        mine.run = 0;
        mine.lanes = lanesAfter(mine.lanes, mine.most ?? AT_ONCE, false, 0);
      }
      // A run of frames with no picture at their exact moment: the moments
      // are off EUMETSAT's own stamps, so ask in windows from here on.
      if (why === NO_PICTURE && !mine.daily) {
        mine.blankRun = (mine.blankRun ?? 0) + 1;
        if (mine.blankRun >= WINDOW_AFTER) mine.windows = true;
        const around = windowAround(frame.time, mine.base || 10);
        if (around && frame.asked !== around) {
          frame.ask = around;
          continue;
        }
      }
      if (transient(why) && attempt < INLINE_TRIES) {
        const wait = backoffMs(attempt, why);
        if (why === UNREACHABLE) {
          mine.holdUntil = Math.max(mine.holdUntil ?? 0, Date.now() + wait);
        } else {
          // eslint-disable-next-line no-await-in-loop
          await sleep(wait);
        }
        continue;
      }
      frame.failed = true;
      frame.why = why;
      mine.missing += 1;
      break;
    }
  }
  updateLoader();
  refreshBar();
}

/** One ask for one frame. Throws, with a plain reason, if it does not arrive. */
async function attemptFrame(mine, i) {
  const frame = mine.frames[i];
  const ask = frame.ask
    ?? (mine.windows && !mine.daily ? windowAround(frame.time, mine.base || 10) : null)
    ?? frame.time;
  frame.asked = ask;
  const res = await fetch(frameUrl(mine.wms, mine.layerId, mine.box, mine.size, ask, mine.format),
    { signal: mine.abort.signal });
  if (!res.ok) {
    const detail = (await res.json().catch(() => null))?.detail ?? '';
    throw Object.assign(new Error(String(res.status)), { why: plainReason(res.status, detail) });
  }
  const blob = await res.blob();
  if (!blob.type.startsWith('image/')) {
    throw Object.assign(new Error(blob.type), { why: plainReason(200, 'rather than an image') });
  }
  const raw = await picture(blob);
  const { hot, thermal, spots, drawn, blank } = await heated(raw.img, mine.format, mine.pxPerKm);
  if (blank) {
    URL.revokeObjectURL(raw.url);
    throw Object.assign(new Error('blank'), { why: NO_PICTURE });
  }
  if (loop !== mine) {
    for (const copy of [raw, hot, thermal]) if (copy) URL.revokeObjectURL(copy.url);
    return;
  }
  frame.raw = raw;
  frame.hot = hot ?? raw;
  frame.thermal = thermal ?? raw;
  frame.spots = spots;
  frame.drawn = drawn;
  Object.assign(frame, copyFor(frame, mine.view));
  mine.done += 1;
  // The newest frame in hand goes on the map as it arrives, until somebody
  // plays, steps or scrubs -- after which the picture is theirs to choose.
  if (!mine.touched && i > mine.at) show(i);
}

async function picture(blob) {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.src = url;
  await img.decode();
  return { url, img };
}

/**
 * A frame's other two drawings -- heat-contrasted and thermal, each null if
 * the browser will not make it -- its hot spots, and how much of it has
 * anything drawn on it at all.
 */
async function heated(img, format = 'image/jpeg', pxPerKm = 1) {
  let drawn = null;
  let spots = [];
  try {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const radius = localRadius(pxPerKm);
    drawn = drawnShare(pixels.data);
    // A flat, one-colour picture is EUMETSAT having nothing for that moment.
    // Only a staring satellite's JPEG: a day of a fly-over product is a
    // transparent PNG with only its detections drawn.
    if (format === 'image/jpeg' && isBlank(pixels.data)) {
      return { hot: null, thermal: null, spots: [], drawn, blank: true };
    }
    // Found on the frame as it came, before either drawing changes it.
    spots = hotSpots(pixels.data, canvas.width, canvas.height, radius);
    const original = new Uint8ClampedArray(pixels.data);
    // Saved as it came: a PNG keeps the gaps between a day's swaths clear.
    const encode = async () => {
      const blob = await new Promise((done) => canvas.toBlob(done, format, 0.92));
      return blob ? picture(blob) : null;
    };
    heatContrast(pixels.data, canvas.width, canvas.height, radius);
    ctx.putImageData(pixels, 0, 0);
    const hot = await encode();
    pixels.data.set(original);
    thermalMap(pixels.data);
    ctx.putImageData(pixels, 0, 0);
    ringSpots(ctx, spots, canvas.width, canvas.height);
    const thermal = await encode();
    return { hot, thermal, spots, drawn };
  } catch {
    // The plain frame is still the frame; losing a drawing of it is not a
    // reason to lose the picture.
    return { hot: null, thermal: null, spots, drawn };
  }
}

/** Ring each hot spot on a thermal frame, in white, sized by the spot. */
function ringSpots(ctx, spots, width, height) {
  ctx.save();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = Math.max(1.5, Math.min(width, height) / 300);
  for (const spot of spots) {
    ctx.beginPath();
    ctx.arc(spot.x * width, spot.y * height, 6 + Math.sqrt(spot.pixels) * 1.5, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

/** Which drawing of a frame a view shows. */
function copyFor(frame, view) {
  if (view === 'thermal') return frame.thermal ?? frame.raw;
  if (view === 'contrast') return frame.hot ?? frame.raw;
  return frame.raw;
}

/** Switch every frame to another drawing, keeping the place. */
function setView(view) {
  if (!loop) return;
  loop.view = view;
  for (const frame of loop.frames) {
    if (frame.raw) Object.assign(frame, copyFor(frame, view));
  }
  if (loop.at >= 0) show(loop.at);
  refreshBar();
}

// ── The loading bar, at the side of the map ────────────────────

function buildLoader() {
  document.querySelector('#loopLoad')?.remove();
  if (!loop) return;
  const total = loop.frames.length;
  const card = el('div', { class: 'loop-load', id: 'loopLoad' },
    el('div', { class: 'loop-load-head' },
      el('b', {}, loop.title || 'Meteosat'),
      el('button', { class: 'loop-x', title: 'Stop and close', onclick: closeLoop }, '✕')),
    el('div', { class: 'loop-load-sub' }, `${loop.span || 'Fetching the history'} over your area`),
    el('div', { class: 'loop-track' }, el('div', { class: 'loop-fill', id: 'loopFill' })),
    el('div', { class: 'loop-count', id: 'loopCount' },
      total ? progressSaid(0, 0, total) : 'Listing the frames…'));
  document.querySelector('.stage')?.append(card);
  updateLoader();
}

function updateLoader() {
  if (!loop) return;
  const total = loop.frames.length || 1;
  const fill = document.querySelector('#loopFill');
  const count = document.querySelector('#loopCount');
  if (fill) fill.style.width = `${Math.round(((loop.done + loop.missing) / total) * 100)}%`;
  if (count && loop.frames.length) {
    const why = loop.missing ? missingSaid(loop.frames).replace(/^\d+ not fetched — /, '') : '';
    count.textContent = progressSaid(loop.done, loop.missing, loop.frames.length)
      + (why && !loop.retrying ? ` (${why})` : '')
      + (loop.holding ? ` · ${loop.holding}` : '')
      + (loop.retrying ? ` · ${loop.retrying}…` : '');
  }
}

function hideLoader() {
  document.querySelector('#loopLoad')?.remove();
}

// ── Showing and playing ────────────────────────────────────────

function show(i) {
  if (!loop || !loop.frames[i]?.img) return;
  loop.at = i;
  const url = loop.frames[i].url;
  if (!loop.overlay) {
    loop.overlay = L.imageOverlay(url, loop.bounds, { pane: 'arealoop', interactive: false })
      .addTo(map);
  } else {
    loop.overlay.setUrl(url);
  }
  refreshBar();
}

function play() {
  if (!loop || loop.playing || loop.done < 2) return;
  loop.touched = true;
  loop.playing = setInterval(() => {
    const i = nextHeld(loop.frames, loop.at);
    if (i >= 0) show(i);
  }, 1000 / loop.speed);
  refreshBar();
}

function pause() {
  if (!loop?.playing) return;
  clearInterval(loop.playing);
  loop.playing = null;
  refreshBar();
}

export function closeLoop() {
  if (!loop) return;
  loop.abort.abort();
  if (loop.playing) clearInterval(loop.playing);
  if (loop.filming) loop.filming.stop = true;
  loop.overlay?.remove();
  loop.outline?.remove();
  for (const frame of loop.frames) {
    for (const copy of new Set([frame.raw, frame.hot, frame.thermal])) {
      if (copy?.url) URL.revokeObjectURL(copy.url);
    }
  }
  loop = null;
  hideLoader();
  document.querySelector('#loopBar')?.remove();
  window.dispatchEvent(new Event('arealoop'));
}

/** Whether an area loop is open. */
export function loopOpen() {
  return loop !== null;
}

function buildBar() {
  document.querySelector('#loopBar')?.remove();
  if (!loop || !loop.frames.length) return;
  const frames = loop.frames;
  const step = (by) => () => {
    pause();
    loop.touched = true;
    const i = nextHeld(frames, Math.max(0, loop.at), by);
    if (i >= 0) show(i);
  };
  // Built once and updated in place: rebuilt on every frame, the slider
  // would be replaced under the pointer and a drag would end at once.
  const parts = {
    play: el('button', { class: 'cop-play', onclick: () => (loop.playing ? pause() : play()) }),
    back: el('button', { class: 'cop-play', title: 'One frame back', onclick: step(-1) }, '‹'),
    scrub: el('input', {
      class: 'loop-scrub', type: 'range', min: '0', max: String(frames.length - 1),
      oninput: (e) => {
        pause();
        loop.touched = true;
        const want = Number(e.target.value);
        const i = frames[want]?.img ? want : nextHeld(frames, want, 1);
        if (i >= 0) show(i);
      },
    }),
    on: el('button', { class: 'cop-play', title: 'One frame on', onclick: step(1) }, '›'),
    when: el('span', { class: 'cop-time loop-when' }),
    speed: el('select', {
      class: 'loop-speed', title: 'Frames a second, playing and in the video',
      onchange: (e) => {
        loop.speed = Number(e.target.value);
        if (loop.playing) { pause(); play(); }
      },
    }, ...SPEEDS.map((sp) => el('option', { value: String(sp), selected: sp === loop.speed },
      `${sp} fps`))),
    heat: el('select', {
      class: 'loop-speed loop-view',
      title: 'Thermal: the heat on a blue-to-yellow scale, hot spots ringed. '
        + 'Heat contrast: the scene dimmed, the hottest pixels red to white. '
        + 'Picture: as EUMETSAT drew it.',
      onchange: (e) => setView(e.target.value),
    }, ...VIEWS.map(([value, label]) => el('option', { value, selected: value === loop.view }, label))),
    spots: el('span', { class: 'loop-spots' }),
    retry: el('button', {
      class: 'loop-heat loop-retry', onclick: () => retryNow(),
    }),
    period: el('button', {
      class: 'loop-heat', title: 'Look further back, or at another time: choose the period again',
      onclick: () => repick(),
    }, '🕘 Period'),
    still: el('button', {
      class: 'loop-heat', title: 'Save this frame as a PNG, stamped with its time',
      onclick: () => saveStill(),
    }, '📷'),
    trace: el('canvas', {
      class: 'loop-trace', height: '26',
      title: 'Heat in each frame — coloured: hot spots, grey: no hot spots, '
        + 'pale blue: not fetched. Click to jump to a frame.',
      onmousemove: (e) => {
        const r = e.target.getBoundingClientRect();
        const i = frameAtFraction(loop.frames.length, (e.clientX - r.left) / r.width);
        e.target.title = stripSaid(loop.frames[i]);
      },
      onclick: (e) => {
        const r = e.target.getBoundingClientRect();
        const i = frameAtFraction(loop.frames.length, (e.clientX - r.left) / r.width);
        const at = loop.frames[i]?.img ? i : nextHeld(loop.frames, i, 1);
        if (at >= 0) { pause(); loop.touched = true; show(at); }
      },
    }),
    traceSaid: el('div', { class: 'loop-trace-said' }),
    rec: el('button', {
      class: 'cop-rec',
      onclick: () => (loop.filming ? (loop.filming.stop = true) : film()),
    }),
  };
  loop.bar = parts;
  // The heat strip only for a heat product: for anything else the "hot
  // spots" are just its reddest pixels, and charting them would mislead.
  const charted = isHeat(loop.title);
  const bar = el('div', { class: 'loop-bar', id: 'loopBar' },
    el('div', { class: 'loop-row' },
      el('span', { class: 'loop-tag', title: `${loop.title} · ${loop.span}` },
        tagSaid(loop.frames, loop.daily)),
      parts.play, parts.back, parts.scrub, parts.on, parts.when, parts.speed, parts.heat,
      parts.spots, parts.retry, parts.period, parts.still, parts.rec,
      el('button', { class: 'loop-x', title: 'Close the area loop (Esc)', onclick: closeLoop }, '✕')),
    charted ? el('div', { class: 'loop-trace-row' }, parts.trace, parts.traceSaid) : null);
  document.querySelector('.stage')?.append(bar);
  refreshBar();
}

/** Draw the heat strip: a bar per frame, the frame showing marked. */
function drawTrace() {
  const canvas = loop?.bar?.trace;
  if (!canvas?.isConnected) return;
  const width = Math.max(60, Math.round(canvas.clientWidth || 300));
  if (canvas.width !== width) canvas.width = width;
  const height = canvas.height;
  const ctx = canvas.getContext('2d');
  const trace = heatTrace(loop.frames);
  const states = frameStates(loop.frames);
  const most = Math.max(1, ...trace.map((v) => v ?? 0));
  const each = width / Math.max(1, trace.length);
  const w = Math.max(1, each - 0.5);
  ctx.clearRect(0, 0, width, height);
  states.forEach((state, i) => {
    const x = i * each;
    if (state === 'missing') {
      // Did not arrive: pale blue the full height, a colour the heat scale
      // never uses, so a gap reads as a gap and never as heat.
      ctx.fillStyle = 'rgba(79,195,247,.28)';
      ctx.fillRect(x, 0, w, height);
      ctx.fillStyle = '#4fc3f7';
      ctx.fillRect(x, 0, w, 2);
      return;
    }
    if (state === 'waiting') {
      ctx.fillStyle = 'rgba(255,255,255,.08)';
      ctx.fillRect(x, height - 2, w, 2);
      return;
    }
    if (state === 'none') {
      // In hand, nothing hot: a plain grey stub, so the picture is clearly there.
      ctx.fillStyle = 'rgba(160,170,190,.55)';
      ctx.fillRect(x, height - 4, w, 4);
      return;
    }
    const v = trace[i];
    const h = Math.max(5, (Math.sqrt(v) / Math.sqrt(most)) * (height - 2));
    ctx.fillStyle = `rgb(${thermalColour(0.45 + 0.55 * (v / most)).join(',')})`;
    ctx.fillRect(x, height - h, w, h);
  });
  if (loop.at >= 0) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(Math.min(width - 2, loop.at * each + each / 2 - 1), 0, 2, height);
  }
  // Why frames are missing, first: the toast that said so is long gone.
  const missing = loop.fetching ? '' : missingSaid(loop.frames);
  loop.bar.traceSaid.textContent = [missing, heatSaid(loop.frames)].filter(Boolean).join(' · ');
  loop.bar.traceSaid.classList.toggle('is-missing', Boolean(missing));
  loop.bar.traceSaid.title = loop.bar.traceSaid.textContent;
}

/** Choose the period again over the same box, and fetch it. */
async function repick() {
  if (!loop || loop.filming) return;
  const { layerId, title, bounds, asked, layer } = loop;
  pause();
  const info = layer ?? { id: layerId, title, newest: null };
  if (!info.newest) {
    // Opened without the panel's layer entry: nothing to say how far back.
    toast('Pick the product in the live panel and highlight the area again.', 'warn');
    return;
  }
  await askAndStartAreaLoop({ layer: info, bounds, last: asked });
}

/** Save the frame on screen, as it is drawn, with its time and the credit. */
async function saveStill() {
  const frame = loop?.frames[Math.max(0, loop.at)];
  if (!frame?.img) return;
  // The drawing on screen: the thermal, heat-contrast or plain picture.
  const { img } = frame;
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const pad = Math.max(6, Math.round(canvas.width / 80));
  const size = Math.max(11, Math.round(canvas.width / 45));
  ctx.font = `600 ${size}px system-ui, sans-serif`;
  const lines = [`${loop.title} · ${frameSaid(frame)}`, CREDIT];
  const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + pad * 2;
  ctx.fillStyle = 'rgba(10,12,16,.72)';
  ctx.fillRect(0, canvas.height - (size * 1.35 * lines.length + pad * 1.5), w, canvas.height);
  ctx.fillStyle = '#ffffff';
  lines.forEach((line, i) => {
    ctx.font = `${i ? 400 : 600} ${i ? Math.round(size * 0.8) : size}px system-ui, sans-serif`;
    ctx.fillText(line, pad, canvas.height - pad - (lines.length - 1 - i) * size * 1.35);
  });
  const blob = await new Promise((done) => canvas.toBlob(done, 'image/png'));
  if (!blob) return;
  const stamp = (frame.time ?? '').split('/')[0].slice(0, 16).replace(/[:T-]/g, '');
  await savePicture(blob, `${(loop.layerId ?? 'meteosat').split(':').pop()}_${stamp}_kaldockhi.png`,
    { title: loop.title, what: 'Frame' });
}

/** Keys while a loop is open: space plays, arrows step, Esc closes. */
function onKey(e) {
  if (!loop || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (t?.closest?.('input, textarea, select, [contenteditable], dialog')) return;
  if (document.querySelector('dialog[open]')) return;
  const act = keyAction(e.key, e.shiftKey);
  if (!act) return;
  // Caught first, and kept: the map would otherwise take the arrows to pan.
  e.preventDefault();
  e.stopPropagation();
  if (act === 'close') { closeLoop(); return; }
  if (act === 'toggle') { if (loop.playing) pause(); else play(); return; }
  if (loop.filming) return;
  pause();
  loop.touched = true;
  const last = loop.frames.length - 1;
  let i;
  if (act === 'first') i = loop.frames[0]?.img ? 0 : nextHeld(loop.frames, 0, 1);
  else if (act === 'last') i = loop.frames[last]?.img ? last : nextHeld(loop.frames, last, -1);
  else {
    const by = { back: -1, on: 1, back10: -10, on10: 10 }[act];
    i = nextHeld(loop.frames, Math.max(0, loop.at), by);
  }
  if (i >= 0) show(i);
}
if (typeof window !== 'undefined') window.addEventListener('keydown', onKey, true);

function refreshBar() {
  const parts = loop?.bar;
  if (!parts) return;
  const at = Math.max(0, loop.at);
  const filming = Boolean(loop.filming);
  parts.play.textContent = loop.playing ? '❚❚' : '▶';
  parts.play.title = loop.playing ? 'Stop' : `Play the ${loop.span.toLowerCase()} on a loop`;
  parts.play.classList.toggle('is-on', Boolean(loop.playing));
  parts.play.disabled = loop.done < 2 || filming;
  for (const b of [parts.back, parts.on, parts.scrub]) b.disabled = filming;
  parts.scrub.value = String(at);
  parts.when.textContent = frameSaid(loop.frames[at]);
  if (!filming) parts.rec.textContent = '⏺ Video';
  parts.rec.title = filming ? 'Stop preparing the video'
    : `Make a video of the ${loop.span.toLowerCase()}: trim, crop and save it as MP4`;
  parts.rec.classList.toggle('is-on', filming);
  parts.rec.disabled = loop.done < 2;
  parts.heat.value = loop.view;
  parts.heat.disabled = filming;
  parts.period.disabled = filming;
  parts.retry.hidden = !loop.missing;
  parts.retry.disabled = Boolean(loop.fetching) || filming;
  parts.retry.textContent = `↻ ${loop.missing} missing`;
  parts.retry.title = `${missingSaid(loop.frames)}. Ask EUMETSAT for them again.`;
  parts.still.disabled = !loop.frames[at]?.img || filming;
  drawTrace();
  const spots = loop.frames[at]?.spots;
  parts.spots.hidden = loop.view === 'picture' || !spots;
  parts.spots.textContent = spotsSaid(spots);
  parts.spots.classList.toggle('is-hot', Boolean(spots?.length));
}

// ── The video ──────────────────────────────────────────────────

async function film() {
  if (!loop || loop.filming || loop.done < 2) return;
  pause();
  const mine = loop;
  const held = mine.frames.filter((f) => f.img);
  // Laid out in the video template: the imagery, and beside it the date, the
  // timeline and a minimap of where it is. See filmtemplate.js.
  const canvas = document.createElement('canvas');
  canvas.width = FILM_W;
  canvas.height = FILM_H;
  const ctx = canvas.getContext('2d');
  mine.filming = { stop: false };
  refreshBar();
  const bounds = boundsOf(mine.bounds);
  const [rings, where, backdrop] = await Promise.all(
    [loadLand(), placeOf(mine.bounds), loadBackdrop(bounds)]);
  // Every frame drawn once, exactly, and kept as a still: the editor then
  // trims, crops and encodes them -- nothing is recorded in real time.
  const stills = [];
  for (const [index, frame] of held.entries()) {
    if (mine.filming.stop || loop !== mine) break;
    drawTemplate(ctx, {
      picture: frame.img, title: mine.title, frames: held, index, bounds, where, rings, backdrop,
      note: `${mine.daily ? `${held.length} days` : `${spanHours(held)} h`} over the highlighted area`
        + (mine.view === 'thermal' ? ' · thermal view, hot spots ringed'
          : mine.view === 'contrast' ? ' · heat contrast on' : ''),
      credit: CREDIT,
    });
    // eslint-disable-next-line no-await-in-loop
    const still = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', 0.92));
    if (still) stills.push(still);
    if (mine.bar) mine.bar.rec.textContent = `■ ${index + 1} / ${held.length}`;
  }
  const stopped = mine.filming.stop;
  if (loop === mine) {
    mine.filming = null;
    refreshBar();
  }
  if (stopped || !stills.length) return;
  await openVideoEditor({
    frames: stills, fps: mine.speed, name: filmName(mine.layerId, held),
    title: `Edit video · ${mine.title}`,
    save: (blob, filename) => savePicture(blob, filename, { title: mine.title, what: 'Video' }),
  });
}

