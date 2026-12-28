// The satellites that cannot be imagery, as live layers.
//
// The imagery flow is: draw an area, pick a date, get a rendered scene.
// Sentinel-1, Sentinel-2 and Landsat live there. These cannot join them, and
// the reason is worth saying rather than leaving as a gap in the picker.
//
// Sentinel-3 and Sentinel-5P are published as NetCDF granules -- a whole swath
// in one file, not tiled and not cloud-optimised. Pulling a hundred-kilometre
// box out of one means downloading the entire granule, and this app's pipeline
// is built on windowed reads of COGs. Different data, different pipeline. The
// weather satellites are further from it still: a geostationary full disc is
// not a scene over your area at all.
//
// EUMETSAT serves all of them as ordinary WMS with no account and no key,
// which is how they arrive here: the current picture, drawn under the imagery.
// Coarse on purpose, and the coarseness is the point. Sentinel-2 sees a field
// once every five days; Sentinel-3 sees the whole planet every day; Meteosat
// sees Europe every ten minutes, including at night.
import { api } from './api.js';
import { askAndStartAreaLoop, isHeat, loopOpen } from './arealoop.js';
import { activeAt, paintMarks } from './incidents.js';
import {
  FILM_H, FILM_W, boundsOf, drawTemplate, loadBackdrop, loadLand, placeOf,
} from './filmtemplate.js';
import { $, debounce, el, savePicture, toast } from './ui.js';
import { openVideoEditor } from './videoeditor.js';

// How often to ask the backend what the newest frame is.
//
// Meteosat publishes every ten minutes. This was a quarter of an hour, on the
// reasoning that it could then be at most one frame behind -- which was never
// true, because the backend was holding the catalogue that says which frame is
// newest for three hours, and every one of these refreshes got the same old
// answer back. The backend now renews it behind the scenes once it is ten
// minutes old, so asking every five minutes is what actually keeps the panel
// within a frame or so of the satellite. The answer is a small piece of JSON
// served from memory; asking is cheap.
const REFRESH_MS = 5 * 60 * 1000;

let map = null;
let drawn = null;
let enabled = false;
let catalogue = null;
let chosen = null;      // { family, layer }
let opacity = 0.8;
// Which of the moments on offer is showing: an index into the chosen layer's
// frames, or null for the newest. null STAYS the newest -- a refresh that
// brings a fresher frame moves the picture on rather than leaving it behind,
// which is what "live" has to mean for a panel that reloads itself every
// quarter of an hour.
let frameAt = null;
// A moment picked with "Go to…", further back than the frames on offer:
// { layerId, frame } while one is showing, else null. Cleared by ⏭, by
// play, and by picking another product.
let jumpTo = null;
// The loop: a timer id while it is playing, null while it is not.
let playing = null;
// Whether the whole catalogue is showing, rather than the handful of products
// per satellite that the backend marks as the everyday ones.
let showAll = false;
let timer = null;
let problem = '';
// The map's box tool, handed in by map.js -- which imports this module, so
// importing it back would be a cycle.
let pickArea = null;

export function initCopernicus(leafletMap, { pickArea: pick } = {}) {
  map = leafletMap;
  pickArea = pick ?? null;
  // Under the cloud mask and the radar, over the basemap. This is a picture
  // of the ground and the air above it, so it belongs at the bottom of the
  // things drawn on top of the map.
  map.createPane('copernicus').style.zIndex = 420;
  map.getPane('copernicus').style.pointerEvents = 'none';
  // Once, on the bar itself rather than on its contents, so it survives the
  // bar being rebuilt -- and passive: false, because a wheel handler that
  // cannot preventDefault scrolls the page instead of the times.
  $('#copBar')?.addEventListener('wheel', onWheel, { passive: false });
  // Panning or zooming makes every frame already fetched the wrong tiles, so
  // the walk starts again over the new view. On moveend rather than on move,
  // or a drag would start forty-eight walks across one gesture.
  map.on('moveend', () => {
    if (enabled && chosen?.layer?.animates) warm();
  });
  // Detected fires over the Fire Temperature picture, with their megawatts.
  map.createPane('copfires').style.zIndex = 612;
  liveFires.group = L.layerGroup([], { pane: 'copfires' }).addTo(map);
  map.on('moveend', debounce(() => syncFires(), 400));
  window.addEventListener('arealoop', () => syncFires());
  buildDock();
  // On from the start, so the map opens with the pinned product -- Meteosat's
  // Fire Temperature RGB -- already drawn rather than behind a button.
  if (PRELOAD) toggle();
}

// Whether the layer switches itself on as the map loads.
export const PRELOAD = true;

/**
 * Which product to draw: the one already on screen if it is still offered,
 * otherwise the pinned one, otherwise the first everyday one, otherwise any.
 */
export function pickLayer(all, currentId) {
  return all.find((c) => c.layer.id === currentId)
    ?? all.find((c) => c.layer.pinned)
    ?? all.find((c) => c.layer.everyday !== false) ?? all[0] ?? null;
}

// ── The layer ──────────────────────────────────────────────────

/**
 * The tile parameters, in one order, for every layer that asks for tiles.
 *
 * The order is the point. Leaflet builds a WMS tile's address from these in
 * the order they were first set, and the browser's cache matches addresses
 * character for character. The layer on screen used to be built with the
 * time in it, and the layer fetching ahead was built without one and given a
 * time afterwards -- so the same tile had two addresses, "...&time=X&width="
 * on one and "...&width=...&time=X" on the other, and not one tile fetched
 * ahead was ever found again by the loop. Every frame of every pass was
 * downloaded twice, which is most of what made it slow.
 *
 * Built here, by one function, with the time always present, the two
 * addresses are the same address and a frame fetched ahead is on screen
 * from memory when the loop reaches it.
 */
export function wmsOptions(layerId, time, extra = {}) {
  return {
    layers: layerId,
    format: 'image/png',
    transparent: true,
    // 1.3.0 is what the capabilities are read at, and mixing versions is how
    // you get axis order wrong and the picture mirrored.
    version: '1.3.0',
    // Always set, even when there is nothing to set it to, so that it is
    // always in the same place in the address. An empty one is dropped by
    // the backend's allow-list on the way through rather than here.
    time: time ?? '',
    pane: 'copernicus',
    ...extra,
  };
}

/** Where a product's tiles come from: its own address (a Detect fires
 * product, which may be NASA's or EUMETSAT's), its family's (NASA's), or the
 * catalogue's (EUMETSAT's). All of them are this app's proxies. */
function tilesFor(pick) {
  return pick?.layer?.wms ?? pick?.family?.wms ?? catalogue.wms;
}

/** Whose data a product is, for the credit. */
function creditFor(pick) {
  return pick?.layer?.attribution ?? pick?.family?.attribution ?? catalogue.attribution;
}

function show() {
  drawn?.remove();
  drawn = null;
  if (!enabled || !chosen || !catalogue) {
    liveFires.group?.clearLayers();
    return;
  }

  let missing = 0;
  // Whichever moment the bar is showing. What that IS depends on the orbit,
  // and the backend has already decided: a whole day for a satellite that
  // flies over, an instant for one that stares.
  //
  // One instant from a polar orbiter is one orbit strip -- a few hundred
  // kilometres of the planet and nothing else, which on a world map reads
  // as a broken layer rather than as a satellite that has not been over the
  // rest of the world yet. A WMS given a TIME range draws everything inside
  // it, so a day is every pass that day, and at three hundred metres that
  // is the globe.
  drawn = L.tileLayer.wms(tilesFor(chosen), wmsOptions(chosen.layer.id, timeParam(), {
    opacity,
    attribution: creditFor(chosen),
  }));
  // A swath does not cover the globe, so missing tiles are ordinary: a polar
  // orbiter has simply not been over that ground today. A run of them
  // everywhere means the layer has moved, which is worth saying rather than
  // showing a blank.
  drawn.on('tileerror', () => {
    missing += 1;
    if (missing === 16) { problem = `${chosen.layer.id} is not answering.`; paint(); }
  });
  drawn.on('tileload', () => {
    if (!problem) return;
    problem = '';
    paint();
  });
  drawn.addTo(map);
  syncFires();
}

async function load() {
  try {
    catalogue = await api.copernicus();
    problem = '';
    // Keep what was chosen if it is still on offer; otherwise take the first
    // live layer of the first family that has one.
    const all = (catalogue.families ?? []).flatMap(
      (family) => family.layers.map((layer) => ({ family, layer })));
    // The pinned one by preference, then an everyday one, so the panel does
    // not open on a product only visible after pressing "all products".
    chosen = pickLayer(all, chosen?.layer?.id);
    if (!all.length) problem = nothingLive(catalogue);
  } catch (err) {
    problem = err.message;
    catalogue = null;
    chosen = null;
  }
  buildDock();
  // The same product as is already drawn: move it on to the new frame, or
  // leave it alone if there is no new frame. Tearing it down and building it
  // again blanks the map for as long as the tiles take, and with a refresh
  // every five minutes that would be the panel flickering on its own.
  if (drawn && drawn.wmsParams?.layers === chosen?.layer?.id) {
    if ((drawn.wmsParams.time ?? '') !== (timeParam() ?? '')) retime();
  } else {
    show();
  }
  // Ahead of being asked for, so the loop does not stutter through its first
  // pass. Only where there is something to animate: a week of orbit strips is
  // seven pictures nobody is going to play.
  if (enabled && chosen?.layer?.animates) warm();
}

/** Which frame is showing: the newest unless scrubbed back. */
export function frameIndex(frames, at) {
  if (!frames?.length) return 0;
  if (at == null) return frames.length - 1;
  return Math.min(Math.max(at, 0), frames.length - 1);
}

/** Where a step of the scrubber lands, with the newest frame meaning "live".
 *
 * Returning null rather than the last index is the whole of what keeps the
 * panel live: an index would pin the picture to whatever the newest frame was
 * when you scrubbed, and ten minutes later that is the one before last.
 */
export function stepFrame(frames, at, step) {
  const last = (frames?.length ?? 0) - 1;
  if (last < 0) return null;
  const next = frameIndex(frames, at) + step;
  return next >= last ? null : Math.max(0, next);
}

/** The next frame of a loop: round the end and back to the start.
 *
 * Deliberately NOT stepFrame. A loop that resolved its last frame to null
 * would land on "live", and live is a moving target -- a loop left running
 * would silently start following the clock instead of replaying the same few
 * hours, and the animation would drift a frame later every time the panel
 * refreshed.
 */
export function nextFrame(frames, at) {
  const last = (frames?.length ?? 0) - 1;
  if (last < 0) return null;
  const next = frameIndex(frames, at) + 1;
  return next > last ? 0 : next;
}

/** How many frames make up about this many minutes. Always at least one. */
export function framesPer(minutes, stepMinutes) {
  // An unknown cadence makes "an hour" meaningless, so the dial moves one
  // frame. Treating it as one minute would make the hour dial jump sixty
  // frames past the end of a list that holds twenty-four.
  if (!(stepMinutes > 0)) return 1;
  return Math.max(1, Math.round(minutes / stepMinutes));
}

/** The TIME parameter for whichever frame is selected. */
export function wmsTime(layer, at) {
  const frames = layer?.frames ?? [];
  if (!frames.length) return layer?.time_default ?? null;
  return frames[frameIndex(frames, at)].time;
}

/**
 * The frame for a moment picked with "Go to…": snapped onto a staring
 * layer's own grid of frames, or the whole day for one that flies over.
 * Clamped to what the layer holds; null for nothing usable.
 */
export function jumpFrame(layer, iso, asDate = false) {
  const newest = layer?.newest ? new Date(layer.newest) : null;
  let when = new Date(iso);
  if (!newest || Number.isNaN(newest.getTime()) || Number.isNaN(when.getTime())) return null;
  const oldest = layer.oldest ? new Date(layer.oldest) : null;
  if (when > newest) when = newest;
  if (oldest && when < oldest) when = oldest;
  if (!layer.animates) {
    const day = when.toISOString().slice(0, 10);
    return { label: day, at: day, time: asDate ? day : `${day}T00:00:00Z/${day}T23:59:59Z` };
  }
  const step = Math.max(1, layer.step_minutes ?? 10) * 60000;
  let snapped = new Date(newest.getTime() - Math.ceil((newest - when) / step) * step);
  if (oldest && snapped < oldest) snapped = new Date(snapped.getTime() + step);
  const time = snapped.toISOString().replace('.000Z', 'Z');
  return { label: time.slice(11, 16), at: time.slice(0, 10), time };
}

/** The jump that applies to the product showing, or null. */
function jumped() {
  return jumpTo && jumpTo.layerId === chosen?.layer?.id ? jumpTo.frame : null;
}

function timeParam() {
  return jumped()?.time ?? wmsTime(chosen?.layer, frameAt);
}

/** Show the product at another moment, back as far as it is held. */
function goTo(iso) {
  const layer = chosen?.layer;
  if (!layer) return;
  const asDate = Boolean(layer.time_as_date ?? chosen.family?.time_as_date);
  const frame = jumpFrame(layer, iso, asDate);
  if (!frame) return;
  pause();
  jumpTo = { layerId: layer.id, frame };
  retime();
  buildBar();
}

/**
 * Step on from a moment picked with Go to, by the layer's own step; back to
 * live on reaching the newest frame. False if no such moment is showing.
 */
function stepAway(by) {
  const away = jumped();
  const layer = chosen?.layer;
  if (!away || !layer) return false;
  const step = layer.animates ? (layer.step_minutes ?? 10) : 24 * 60;
  const next = new Date(new Date(away.time.split('/')[0]).getTime() + by * step * 60000);
  if (next >= new Date(layer.newest)) {
    jumpTo = null;
    frameAt = null;
    retime();
    buildBar();
  } else {
    goTo(next.toISOString());
  }
  return true;
}

/** The small "Go to…" box: a date and time, and steps back from now. */
function askGoTo() {
  const layer = chosen?.layer;
  if (!layer) return;
  document.querySelector('.cop-goto')?.remove();
  const daily = !layer.animates;
  const cut = daily ? 10 : 16;
  const shown = jumped()?.time?.split('/')[0] ?? layer.newest;
  const at = el('input', {
    type: daily ? 'date' : 'datetime-local', class: 'lp-at',
    value: shown ? new Date(shown).toISOString().slice(0, cut) : '',
    max: layer.newest ? new Date(layer.newest).toISOString().slice(0, cut) : null,
    min: layer.oldest ? new Date(layer.oldest).toISOString().slice(0, cut) : null,
  });
  const back = (days) => el('button', {
    type: 'button', class: 'lp-chip',
    onclick: () => {
      const from = new Date(layer.newest).getTime() - days * 86400000;
      at.value = new Date(from).toISOString().slice(0, cut);
    },
  }, `${days} d ago`);
  const box = el('dialog', { class: 'gif-box cop-goto' },
    el('form', { method: 'dialog' },
      el('h3', {}, `Go to · ${shortName(layer)}`),
      el('p', {}, layer.oldest
        ? `Show the whole view at any moment back to ${new Date(layer.oldest).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}. `
          + '⏭ on the bar comes back to live.'
        : 'Show the whole view at another moment. ⏭ on the bar comes back to live.'),
      el('div', { class: 'lp-chips' }, back(1), back(2), back(3), back(7), back(14)),
      el('div', { class: 'lp-end' }, at, daily ? null : el('small', {}, 'UTC')),
      el('div', { class: 'row' },
        el('button', { class: 'btn btn-ghost btn-sm', value: 'cancel', formnovalidate: true }, 'Cancel'),
        el('button', { class: 'btn btn-primary btn-sm', value: 'ok' }, 'Go'))));
  document.body.append(box);
  box.addEventListener('close', () => {
    const ok = box.returnValue === 'ok' && at.value;
    box.remove();
    if (ok) goTo(`${at.value.length === 10 ? `${at.value}T12:00` : at.value}:00Z`);
  });
  box.showModal();
}

/** Which of a family's products the panel lists.
 *
 * The everyday handful, unless everything was asked for -- and whatever is
 * currently drawn, always, because a list that can hide the thing it is
 * showing leaves no way back to it.
 */
export function productsShown(layers, all, chosenId) {
  return (layers ?? []).filter(
    (layer) => all || layer.everyday !== false || layer.id === chosenId);
}

/** What to say when EUMETSAT answered but nothing it holds is current. */
function nothingLive(got) {
  const stale = (got.families ?? []).reduce((n, f) => n + (f.stale ?? 0), 0);
  const hours = Math.round(got.live_within_hours ?? 36);
  if (stale) {
    return `EUMETSAT has ${stale} matching layers but none from the last `
      + `${hours} h. Shown only when current.`;
  }
  return 'No Sentinel, Meteosat or Metop layers at EUMETSAT'
    + `${got.catalogue_size ? ` among ${got.catalogue_size} layers` : ''}.`;
}

// ── The panel ──────────────────────────────────────────────────

function buildDock() {
  const dock = $('#copernicusDock');
  if (!dock) return;
  const families = (catalogue?.families ?? []).filter((f) => f.layers.length);
  const held = families.reduce((n, f) => n + f.layers.length, 0);
  const listed = families.reduce(
    (n, f) => n + productsShown(f.layers, showAll, chosen?.layer?.id).length, 0);
  dock.innerHTML = '';
  dock.append(
    // Built with its state, because this runs on every refresh: built plain,
    // the button read off while the layer was on the map.
    el('button', { class: `cop-toggle${enabled ? ' is-on' : ''}`, id: 'copToggle',
      onclick: toggle },
      el('span', { class: 'cop-mark' }, '🛰'), 'Live satellites'),
    el('div', { class: 'cop-body', id: 'copBody', hidden: !enabled },
      ...families.map((family) => el('div', { class: `cop-family cop-family-${family.key}` },
        el('div', { class: 'cop-name' },
          el('i', { style: `background:${family.colour}` }),
          family.short,
          el('small', {}, family.resolution),
          // Said out loud, because the list below is a shortlist now.
          el('small', { class: 'cop-many' }, (() => {
            const shown = productsShown(
              family.layers, showAll, chosen?.layer?.id).length;
            return shown < family.layers.length
              ? `${shown} of ${family.layers.length}`
              : `${shown} product${shown === 1 ? '' : 's'}`;
          })())),
        // The everyday handful rather than the whole catalogue. EUMETSAT
        // serves a dozen or more products per satellite, and a panel that
        // opens with forty buttons on it opens with nothing in particular on
        // it. The rest are behind one button at the bottom.
        el('div', { class: 'cop-layers' },
          ...productsShown(family.layers, showAll, chosen?.layer?.id)
            .map((layer) => el('button', {
              class: `cop-layer${layer.id === chosen?.layer?.id ? ' is-on' : ''}`,
              title: `${layer.pinned ? 'Pinned — opens with the map. ' : ''}`
                + `${layer.title} — ${layer.id}`,
              onclick: () => {
        chosen = { family, layer };
        pause();
        stopWarming();
        buildDock();
        show();
        if (layer.animates) warm();
      },
            }, layer.pinned ? `📌 ${shortName(layer)}` : shortName(layer)))))),
      listed < held || showAll
        ? el('button', {
          class: `cop-more${showAll ? ' is-on' : ''}`,
          title: 'Every product EUMETSAT is serving from these satellites',
          onclick: () => { showAll = !showAll; buildDock(); },
        }, showAll ? `Just the everyday ${listedEveryday(families)}`
          : `All ${held} products`)
        : null,
      // The chosen product's history over one place, played and saved as a
      // video: up to a fortnight of Meteosat, or a month of a fly-over
      // satellite's whole days, ending now or at any time still held.
      chosen?.layer && pickArea
        ? el('button', {
          class: 'cop-area', id: 'copArea',
          title: `Drag a box on the map, then choose how far back to look: `
            + `${shortName(chosen.layer)} over it, ${areaSpan(chosen.layer)}, ending now or `
            + 'earlier, to play and save as a video',
          onclick: askForArea,
        }, `⬚ Highlight an area · ${areaSpan(chosen.layer)}`)
        : null,
      families.length
        ? el('label', { class: 'cop-fade' }, 'Fade',
          el('input', {
            type: 'range', min: '20', max: '100', value: String(opacity * 100),
            oninput: (e) => {
              opacity = Number(e.target.value) / 100;
              drawn?.setOpacity(opacity);
            },
          }))
        : null,
      el('div', { class: 'cop-count', id: 'copCount' }, 'Loading…'),
      el('div', { class: 'cop-note', id: 'copNote' }, '')));
  paint();
  buildBar();
}

// ── The time bar ───────────────────────────────────────────────
//
// Out of the side panel and onto the map, because it is not a setting: it is
// what you are looking at. A geostationary satellite publishes a frame every
// ten minutes, so the interesting thing about it is not which product is
// selected but which minute is on screen -- and the way you find out what a
// front is doing is to play it.

// How long each frame is held when the loop is running. Faster than this and
// a frame is gone before the tiles for it have arrived; slower and it stops
// reading as motion.
const FRAME_MS = 550;

function buildBar() {
  const bar = $('#copBar');
  if (!bar) return;
  const layer = chosen?.layer;
  const frames = layer?.frames ?? [];
  bar.innerHTML = '';
  bar.hidden = !enabled || frames.length < 2;
  if (bar.hidden) { pause(); return; }

  const now = jumped() ?? frames[frameIndex(frames, frameAt)];
  const hop = (by) => () => {
    pause();
    if (stepAway(by)) return;
    frameAt = stepFrame(frames, frameAt, by);
    retime();
    refreshBar();
  };
  // An hour at a time on the left dial, one frame on the right, which is what
  // the two dials mean on every weather map that has them.
  const anHour = framesPer(60, layer.step_minutes);

  // Filtered, because append() is the DOM's and not el()'s: handed a null it
  // inserts the text "null" rather than skipping it, which is how a bar with
  // no clock on it came to read "nullnull".
  bar.append(...[
    layer.animates
      ? el('button', {
        class: `cop-play${playing ? ' is-on' : ''}`, id: 'copPlay',
        title: playing ? 'Stop' : 'Play the last few hours, on a loop',
        onclick: () => (playing ? pause() : play()),
      }, playing ? '❚❚' : '▶')
      // A satellite that flies over has no animation to offer: consecutive
      // frames are two different strips of the planet a day apart, and a loop
      // of those is a slideshow, not weather moving.
      : el('span', { class: 'cop-noplay', title: 'Only Meteosat updates fast '
        + 'enough to animate — these frames are a day apart' }, '·'),
    el('span', { class: 'cop-date', id: 'copDate' }, dateLabel(now)),
    dial(layer.animates ? anHour : 1, hop),
    layer.animates ? el('span', { class: 'cop-colon' }, ':') : null,
    layer.animates ? dial(1, hop, true) : null,
    el('span', { class: 'cop-time', id: 'copTime' }, clockLabel(layer, now)),
    el('button', {
      class: `cop-latest${jumped() ? ' is-on' : ''}`, id: 'copGoTo',
      title: 'Go to any date and time this product is still held for',
      onclick: askGoTo,
    }, '📅'),
    el('button', {
      class: `cop-latest${frameAt == null && !jumped() ? ' is-on' : ''}`, id: 'copLatest',
      title: 'The newest frame, and it stays the newest frame',
      onclick: () => {
        pause();
        const was = jumped();
        jumpTo = null;
        frameAt = null;
        retime();
        if (was) buildBar(); else refreshBar();
      },
    }, '⏭'),
    // How much of the eight hours is in hand. Shown only while it is still
    // arriving: a bar that reads "48/48" forever is furniture.
    el('span', { class: 'cop-warm', id: 'copWarm' }, warmSaid()),
    layer.animates
      ? el('button', {
        class: `cop-rec${filming ? ' is-on' : ''}`, id: 'copRec',
        title: filming ? 'Stop preparing the video' : 'Make a video of the loop: trim, crop and save it as MP4',
        onclick: () => (filming ? stopFilm() : startFilm()),
      }, filming ? '■' : '●')
      : null,
  ].filter((node) => node != null));
}

/** One up/down pair, stepping by a fixed number of frames. */
function dial(by, hop, minor = false) {
  return el('span', { class: `cop-dial${minor ? ' is-minor' : ''}` },
    el('button', { class: 'cop-nudge', title: 'Later', onclick: hop(by) }, '⌃'),
    el('button', { class: 'cop-nudge', title: 'Earlier', onclick: hop(-by) }, '⌄'));
}

/** "20 Sept", from the day a frame falls on. */
export function dateLabel(frame) {
  const on = frame?.at;
  if (!on) return '';
  const when = new Date(`${on}T12:00:00Z`);
  return Number.isNaN(when.valueOf()) ? on
    : when.toLocaleDateString('en-GB', { day: 'numeric', month: 'short',
                                         timeZone: 'UTC' });
}

/** "18:00" for a satellite that stares, and nothing for one that flies over.
 *
 * A whole day of orbit strips has no clock reading. Showing 00:00 for it
 * would be a time nobody can act on -- it is not when the satellite passed
 * over, it is where the range this app asked for happens to start.
 */
export function clockLabel(layer, frame) {
  return layer?.animates ? (frame?.label ?? '') : 'all day';
}

/** "12/48" while the frames are still arriving, and nothing once they are. */
function warmSaid() {
  if (!warmOf || warmed >= warmOf) return '';
  return `${warmed}/${warmOf}`;
}

function refreshBar() {
  const layer = chosen?.layer;
  const frames = layer?.frames ?? [];
  if (!frames.length) return;
  const now = jumped() ?? frames[frameIndex(frames, frameAt)];
  const date = $('#copDate');
  const time = $('#copTime');
  if (date) date.textContent = dateLabel(now);
  if (time) time.textContent = clockLabel(layer, now);
  $('#copLatest')?.classList.toggle('is-on', frameAt == null && !jumped());
  const warmNode = $('#copWarm');
  if (warmNode) warmNode.textContent = warmSaid();
  const rec = $('#copRec');
  if (rec) {
    rec.textContent = filming ? `■ ${filming.made ?? 0}/${filming.of ?? ''}` : '●';
    rec.classList.toggle('is-on', Boolean(filming));
    rec.title = filming ? 'Stop preparing the video' : 'Make a video of the loop: trim, crop and save it as MP4';
  }
  const play = $('#copPlay');
  if (play) {
    play.textContent = playing ? '❚❚' : '▶';
    play.classList.toggle('is-on', Boolean(playing));
    play.title = playing ? 'Stop' : 'Play the last few hours, on a loop';
  }
  paint();
}

// ── Fetching the frames before they are wanted ─────────────────
//
// Asked for: have the last eight hours in hand so it runs smooth. A loop that
// fetches each frame as it reaches it stutters on the first pass through --
// worse over a slow connection, and worst exactly when somebody is watching
// something happen.
//
// So the frames are walked once, ahead of time, one at a time. One at a time
// rather than all at once on purpose: forty-eight frames of a dozen tiles is
// six hundred requests, and firing those together would compete with the
// frame actually on screen and hammer a free service. Sequential is polite,
// bounded, and easy to stop.
//
// Each frame is drawn into its own layer at zero opacity and removed once it
// has loaded. Removing it does not lose anything: the tiles are in the
// browser's cache and in this app's own cache behind it, so when the loop
// reaches that frame the pictures are already there.

let warming = null;      // the run in progress, so a new one can cancel it
let warmed = 0;          // how many frames of the current layer are in hand
let warmOf = 0;

/**
 * The order to fetch the frames in: newest first.
 *
 * It used to be oldest first, which is the order the loop plays in and the
 * wrong order to fetch in. The newest frame is the one on screen and the one
 * anybody opening a live panel is looking at; the one from eight hours ago is
 * the one least likely to be wanted, and it was being fetched first while the
 * present waited at the back of the queue. Scrubbing back from now, too, goes
 * through the newest frames first -- so newest-first has the frames in hand
 * in the order somebody reaches them.
 *
 * The loop still PLAYS oldest to newest. That is the direction time goes, and
 * nothing about fetching changes it.
 */
export function warmOrder(frames) {
  return [...(frames ?? [])].reverse();
}

// How long the walk waits for the frame on screen before starting anyway.
// Long enough for an ordinary view to arrive, short enough that a slow tile
// somewhere does not hold the rest of the eight hours back.
const ON_SCREEN_FIRST_MS = 6000;

/** Resolve once the layer on screen has finished, or after a while regardless. */
function onScreenLoaded() {
  return new Promise((done) => {
    const layer = drawn;
    if (!layer || !layer.isLoading?.()) { done(); return; }
    const finish = () => { clearTimeout(bell); layer.off('load', finish); done(); };
    const bell = setTimeout(finish, ON_SCREEN_FIRST_MS);
    layer.on('load', finish);
  });
}

/** Walk the frames, fetching each one, until they are all in hand. */
async function warm() {
  const layer = chosen?.layer;
  const frames = layer?.frames ?? [];
  if (!map || !enabled || !catalogue || frames.length < 2) return;
  // Whatever was walking is told to stop before this one starts. Two walks
  // over one view is twice the requests for the same tiles.
  if (warming) warming.stop = true;
  const run = { id: layer.id, stop: false };
  warming = run;
  warmed = 0;
  warmOf = frames.length;
  refreshBar();

  // The picture somebody is looking at, before any of the ones they are not.
  // Started together, the walk's requests queued in front of the visible
  // layer's in the browser's six connections, and the frame on screen -- the
  // only one that mattered at that moment -- arrived last.
  await onScreenLoaded();

  for (const frame of warmOrder(frames)) {
    if (run.stop || !enabled) break;
    // eslint-disable-next-line no-await-in-loop
    await oneFrame(frame);
    if (run.stop) break;
    warmed += 1;
    refreshBar();
  }
  if (warming === run) warming = null;
  if (!filming) coolOven();
  refreshBar();
}

/** The hidden layer the walk and the recorder both fetch through.
 *
 * ONE layer, retimed, rather than one per frame. Adding and removing
 * forty-eight layers leaves tiles in flight whose layer has gone, and when
 * one of those lands Leaflet reaches for a map that is no longer there --
 * measured: twenty-four "_fadeAnimated of null" errors per walk, one per
 * frame. Retiming has nothing to orphan.
 */
let oven = null;

function heatOven(time) {
  if (oven || !map || !catalogue || !chosen) return oven;
  // Through wmsOptions, with a time from the start, so every tile this asks
  // for has exactly the address the layer on screen will ask for later.
  oven = L.tileLayer.wms(tilesFor(chosen), wmsOptions(chosen.layer.id, time, {
    opacity: 0,
  }));
  oven.addTo(map);
  return oven;
}

function coolOven() {
  oven?.remove();
  oven = null;
}

/** Fetch one frame invisibly, and hand back its loaded tile images. */
function oneFrame(frame) {
  return new Promise((done) => {
    const fresh = !oven;
    const layer = heatOven(frame.time);
    if (!layer) { done([]); return; }
    let settled = false;
    const bell = setTimeout(finish, WARM_WAIT_MS);
    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(bell);
      layer.off('load', finish);
      // Handed over while the layer is still on the page. A detached <img>
      // still draws, but its bounding box collapses to nothing and every
      // tile would land in the top-left corner.
      done([...(layer._container?.querySelectorAll('img') ?? [])]);
    }
    layer.on('load', finish);
    // A layer just built for this frame is already asking for it. Retiming it
    // to the same time would redraw it -- cancelling every tile in flight and
    // asking for the same ones again.
    if (fresh) return;
    try {
      layer.setParams({ time: frame.time });
    } catch {
      finish();
    }
  });
}

/** How long to wait on one frame before moving to the next. */
const WARM_WAIT_MS = 8000;

/** Stop any walk in progress. */
function stopWarming() {
  if (warming) warming.stop = true;
  warming = null;
  warmed = 0;
  warmOf = 0;
  if (!filming) coolOven();
}

// ── Recording the loop ─────────────────────────────────────────
//
// A video of the eight hours, made from the same frames the loop plays.
//
// This is only possible because the tiles come through this app now. A canvas
// with a cross-origin image drawn into it is tainted, and a tainted canvas
// refuses to hand back its pixels -- captureStream included. Fetched straight
// from EUMETSAT, every one of these frames would poison the recording.
//
// What goes in it: the satellite, the borders, and the time. NOT the basemap,
// which comes from somebody else's tile server and would taint the canvas
// after all -- so the coastlines in the video are the satellite's own, which
// at true colour is most of what a basemap was drawing anyway.

// How long each satellite frame is held in the video. Slower than the live
// loop: a video is watched rather than glanced at, and a front crossing the
// country at eight frames a second is a flicker.
const FILM_HOLD_MS = 260;

let filming = null;

async function startFilm() {
  const layer = chosen?.layer;
  const frames = layer?.frames ?? [];
  if (filming || !map || frames.length < 2) return;
  pause();

  const box = map.getContainer().getBoundingClientRect();
  // The map is drawn onto `shot`, and the shot laid out in the video template
  // -- the date, the timeline and a minimap of where -- on `canvas`. Each
  // frame is kept as a still and handed to the video editor, which trims,
  // crops and encodes them as an MP4. See videoeditor.js.
  const shot = document.createElement('canvas');
  shot.width = Math.round(box.width);
  shot.height = Math.round(box.height);
  const canvas = document.createElement('canvas');
  canvas.width = FILM_W;
  canvas.height = FILM_H;
  const ctx = canvas.getContext('2d');
  const viewed = boundsOf(map.getBounds());
  const [rings, where, backdrop] = await Promise.all(
    [loadLand(), placeOf(map.getBounds()), loadBackdrop(viewed)]);
  const template = {
    title: layer.title, frames, bounds: viewed, where, rings, backdrop,
    note: `${chosen.family.short} · the view on screen`, credit: creditFor(chosen) ?? '',
  };
  filming = { stop: false, made: 0, of: frames.length };
  refreshBar();

  const stills = [];
  const outlines = await bordersForFilm();
  for (const [index, frame] of frames.entries()) {
    if (filming?.stop) break;
    // eslint-disable-next-line no-await-in-loop
    await filmFrame(shot.getContext('2d'), shot, frame, outlines, box);
    drawTemplate(ctx, { ...template, picture: shot, index });
    // eslint-disable-next-line no-await-in-loop
    const still = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', 0.92));
    if (still) stills.push(still);
    filming.made = index + 1;
    refreshBar();
  }
  const stopped = filming?.stop;
  filming = null;
  if (!warming) coolOven();
  refreshBar();
  if (stopped || !stills.length) return;
  await openVideoEditor({
    frames: stills, fps: Math.round(1000 / FILM_HOLD_MS), name: filmName(layer, frames),
    title: `Edit video · ${layer.title}`,
    save: (blob, filename) => savePicture(blob, filename, { title: layer.title, what: 'Video' }),
  });
}

function stopFilm() {
  if (filming) filming.stop = true;
}

/** Draw the map as it stands at one frame: the satellite and the borders. */
async function filmFrame(ctx, canvas, frame, outlines, box) {
  const tiles = await oneFrame(frame);
  ctx.fillStyle = '#05070b';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (const img of tiles) {
    const at = img.getBoundingClientRect();
    if (!img.complete || !img.naturalWidth) continue;
    try {
      ctx.drawImage(img, at.left - box.left, at.top - box.top,
                    at.width, at.height);
    } catch { /* one tile that will not draw is not a reason to lose the film */ }
  }
  drawFilmBorders(ctx, outlines);
}

async function bordersForFilm() {
  try {
    const got = await api.trackerOutlines();
    return (got.outlines ?? []).filter((o) => o.level === 'country');
  } catch {
    // The satellite is the subject; borders are an aid. A video without them
    // is worth more than no video.
    return [];
  }
}

function drawFilmBorders(ctx, outlines) {
  if (!outlines.length) return;
  ctx.save();
  ctx.strokeStyle = 'rgba(255, 96, 92, 0.85)';
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  for (const outline of outlines) {
    const shape = outline.shape;
    const parts = shape?.type === 'Polygon' ? shape.coordinates
      : shape?.type === 'MultiPolygon' ? shape.coordinates.flat() : [];
    for (const ring of parts) {
      ctx.beginPath();
      ring.forEach(([lon, lat], i) => {
        const at = map.latLngToContainerPoint([lat, lon]);
        if (i === 0) ctx.moveTo(at.x, at.y);
        else ctx.lineTo(at.x, at.y);
      });
      ctx.stroke();
    }
  }
  ctx.restore();
}

function held(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

/** The video's name, without its extension: product, first and last frame. */
function filmName(layer, frames) {
  const from = frames[0]?.time?.slice(0, 16).replace(/[:T]/g, '') ?? '';
  const to = frames[frames.length - 1]?.time?.slice(11, 16).replace(':', '') ?? '';
  return `${(layer?.id ?? 'satellite').split(':').pop()}_${from}-${to}_kaldockhi`;
}

function play() {
  const frames = chosen?.layer?.frames ?? [];
  if (playing || frames.length < 2) return;
  // The loop is the recent hours: back from a Go to, to them.
  if (jumped()) { jumpTo = null; buildBar(); }
  // Start from the oldest frame rather than from wherever the scrubber sits,
  // so pressing play always gives the whole loop instead of the tail of it.
  frameAt = 0;
  retime();
  playing = setInterval(() => {
    const on = chosen?.layer?.frames ?? [];
    if (on.length < 2) { pause(); return; }
    frameAt = nextFrame(on, frameAt);
    retime();
    refreshBar();
  }, FRAME_MS);
  refreshBar();
}

function pause() {
  if (!playing) return;
  clearInterval(playing);
  playing = null;
  refreshBar();
}

/** How many products the short list holds, for the button that goes back. */
function listedEveryday(families) {
  return families.reduce(
    (n, f) => n + productsShown(f.layers, false, chosen?.layer?.id).length, 0);
}

/** Retime the drawn layer in place.
 *
 * setParams rather than a rebuild: scrubbing across a week is seven steps, and
 * tearing the layer down and building it again at each one flashes the map
 * empty seven times.
 */
function retime() {
  if (!drawn) { show(); return; }
  // Always the time key, even empty, so it keeps its place in the address.
  drawn.setParams({ time: timeParam() ?? '' });
  syncFires();
}

// ── Detected fires on the live heat picture ────────────────────
//
// The Fire Temperature RGB shows where it is hot; it cannot say whether that
// is a fire or how big. NASA FIRMS's thermal detections can, in megawatts, so
// over a heat product they are drawn on top: the ones made in the hours
// before the frame on screen (see incidents.js), following the frame as it
// is scrubbed or played.

const liveFires = { group: null, fires: [], covered: null, at: 0, asking: null };
const LIVE_REASK_MS = 10 * 60 * 1000;
const LIVE_HOURS = 48;

function heatShown() {
  return enabled && chosen && isHeat(chosen.layer.title) && map.getZoom() >= 4 && !loopOpen();
}

function frameTime() {
  const time = timeParam();
  return time ? String(time).split('/')[0] : new Date().toISOString();
}

async function syncFires() {
  if (!liveFires.group) return;
  if (!heatShown()) { liveFires.group.clearLayers(); return; }
  const view = map.getBounds();
  const stale = Date.now() - liveFires.at > LIVE_REASK_MS;
  if (stale || !liveFires.covered?.contains(view)) {
    const wide = view.pad(0.3);
    const ask = api.fires({
      west: Math.max(-180, wide.getWest()), south: Math.max(-90, wide.getSouth()),
      east: Math.min(180, wide.getEast()), north: Math.min(90, wide.getNorth()),
      hours: LIVE_HOURS,
    });
    liveFires.asking = ask;
    try {
      const got = await ask;
      if (liveFires.asking !== ask) return;
      liveFires.fires = got.fires ?? [];
      liveFires.covered = wide;
      liveFires.at = Date.now();
    } catch {
      return;       // the Active fires panel says why, if anybody asks it
    }
  }
  if (!heatShown()) { liveFires.group.clearLayers(); return; }
  paintMarks(liveFires.group, activeAt(liveFires.fires, frameTime()),
    { autoPanPaddingBottomRight: [260, 150] });
}

/** Scrolling over the bar walks the frames: down is back in time. */
function onWheel(e) {
  const frames = chosen?.layer?.frames ?? [];
  if (frames.length < 2) return;
  // Otherwise the page scrolls underneath instead, which is the one thing a
  // reader cannot mean by scrolling on a row of times.
  e.preventDefault();
  pause();
  if (stepAway(e.deltaY > 0 ? -1 : 1)) return;
  frameAt = stepFrame(frames, frameAt, e.deltaY > 0 ? -1 : 1);
  retime();
  refreshBar();
}

/** A label that fits, from a title that does not. */
function shortName(layer) {
  // A Detect fires product is already named for its button -- which
  // satellite, how sharp or how often -- and its satellite is not the
  // heading above it, so it is shown whole.
  if (layer.source_family) return layer.title;
  return layer.title
    // The satellite's name is already the heading above the list, so it is
    // only taking room away from the part that says which product this is.
    .replace(/^(sentinel[-\s]?[35]p?|metop[-\s]?[abc]?|meteosat|msg|mtg|fci|seviri|avhrr)\s*/i, '')
    // "GOES-East · GeoColor" under the GOES heading: "East · GeoColor".
    .replace(/^goes[-\s]/i, '')
    .replace(/\s*\(.*\)\s*$/, '')
    .trim()
    .slice(0, 18) || layer.id.split(':').pop().slice(0, 18);
}

/** What an area loop of this product covers. */
export function areaSpan(layer) {
  return layer?.animates ? 'up to 14 days' : 'up to 31 days';
}

/** Arm the box tool; the box drawn becomes a loop of the chosen product's history. */
function askForArea() {
  const layer = chosen?.layer;
  if (!layer || !pickArea) return;
  const armed = pickArea((bounds) => {
    askAndStartAreaLoop({ layer, bounds });
  }, 'box');
  if (armed) toast('Drag a box over the area, then choose how far back to look.');
}

function toggle() {
  enabled = !enabled;
  $('#copToggle').classList.toggle('is-on', enabled);
  $('#copBody').hidden = !enabled;
  if (enabled) {
    load();
    timer = setInterval(load, REFRESH_MS);
  } else {
    clearInterval(timer);
    timer = null;
    pause();
    stopWarming();
    drawn?.remove();
    drawn = null;
    liveFires.group?.clearLayers();
  }
  paint();
  buildBar();
}

function paint() {
  const count = $('#copCount');
  const note = $('#copNote');
  if (!count || !note || !enabled) return;

  if (!chosen) {
    count.textContent = catalogue ? 'Nothing current' : 'Loading…';
    note.textContent = problem;
    return;
  }

  const age = chosen.layer.age_minutes;
  count.textContent = `${chosen.family.short} · ${
    age == null ? 'live' : age < 60 ? `${age} min ago`
      : `${Math.round(age / 60)} h ago`}`;

  const lines = [
    chosen.layer.animates
      ? (playing
        ? 'Playing the last few hours on a loop.'
        : 'A frame every '
          + `${chosen.layer.step_minutes ?? 10} minutes. Press play, or scroll `
          + 'the times to go back.')
      : frameAt == null
        ? 'Today: every pass so far, which at this scale is the whole Earth. '
          + 'One instant would be a single orbit strip. Scroll the dates to go '
          + 'back.'
        : 'One whole day: every pass that day.',
    chosen.family.about,
    // A fire product from a satellite that flies over draws only the pixels
    // where it detected a fire. Over most of the map, most days, that is
    // nothing at all -- which looks exactly like a layer that failed.
    !chosen.layer.animates && /fire|frp/i.test(chosen.layer.title)
      ? 'This draws only the pixels where a fire was detected, so an empty map '
        + 'means no fires were seen there, not a broken layer.'
      : '',
  ];
  if (catalogue.attribution === 'synthetic') {
    lines.push('Demo mode: the tiles are stand-ins.');
  } else {
    // Said once, because it is the question the picker raises: why are these
    // two not in the list of satellites you can search by date?
    if (!['nasa', 'goes'].includes(chosen.layer.source_family ?? chosen.family.key)) {
      lines.push('Published as NetCDF rather than tiled GeoTIFF, so these are '
        + 'live layers rather than scenes you can pick a date for.');
    }
    lines.push(creditFor(chosen));
  }
  if (problem) lines.push(problem);
  note.textContent = lines.filter(Boolean).join(' ');
}
