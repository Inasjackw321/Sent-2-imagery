// Tests for the internet connectivity panel.
//
// Run with:  node --test tests/connectivity.test.mjs
//
// The backend decides what each probe is saying. This half decides whether
// the reader can see it: whether the probes that just went dark stand out
// from the thousands that did not, and whether the headline number is the
// right fraction of the right thing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { areaSaid, cornersParam, countLine, edges, isGraphWindow, KEY_ORDER, STATES,
         toArea, whereSaid } from '../frontend/js/connectivity.js';

const SOURCE = readFileSync(
  new URL('../frontend/js/connectivity.js', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../frontend/css/app.css', import.meta.url), 'utf8');
const HTML = readFileSync(new URL('../frontend/index.html', import.meta.url), 'utf8');
const MAP = readFileSync(new URL('../frontend/js/map.js', import.meta.url), 'utf8');
const api = readFileSync(new URL('../frontend/js/api.js', import.meta.url), 'utf8');

// ── The headline ───────────────────────────────────────────────

const answer = (summary, extra = {}) => ({
  count: 1, hours: 6, summary: { up: 0, down: 0, back: 0, gone: 0, share_down: 0, ...summary },
  ...extra,
});

test('the headline says how many went offline, and out of how many', () => {
  const said = countLine(answer({ up: 90, down: 6, back: 4, share_down: 0.06 }));
  assert.match(said, /<b>94<\/b> of 100 online/);
  assert.match(said, /<b class="net-bad">6<\/b> went offline in the last 6 h \(6\.0%\)/);
  assert.match(said, /4 came back/);
});

test('ones already offline before the window are not in the denominator', () => {
  // Five already gone since last week could not go offline today. Counting
  // them would make "2 of 17" out of what is really "2 of 12".
  const said = countLine(answer({ up: 10, down: 2, gone: 5, share_down: 2 / 12 }));
  assert.match(said, /of 12 online/);
  assert.doesNotMatch(said, /of 17/);
});

test('a quiet window is said to be quiet, not left blank', () => {
  const said = countLine(answer({ up: 40 }));
  assert.match(said, /none went offline in the last 6 h/);
  assert.doesNotMatch(said, /net-bad/);
});

test('no probes at all is said in words', () => {
  assert.equal(countLine({ count: 0, hours: 6, summary: {} }),
               'No RIPE Atlas probes in view');
});

test('a capped answer says so, and what to do about it', () => {
  assert.match(countLine(answer({ up: 1 }, { capped: true })), /not every page came back/);
  assert.doesNotMatch(countLine(answer({ up: 1 })), /not every page/);
});

// ── What stands out ────────────────────────────────────────────

test('going offline is the biggest, brightest thing on the map', () => {
  // A continental view is thousands of steady probes. The three that just
  // went dark have to be the first thing seen, not the last.
  assert.ok(STATES.down.radius > STATES.back.radius);
  assert.ok(STATES.back.radius > STATES.gone.radius);
  assert.ok(STATES.gone.radius > STATES.up.radius);
  assert.ok(STATES.down.fill > STATES.up.fill);
});

test('and is drawn last, on top of everything else', () => {
  assert.match(SOURCE,
    /const LAYERING = \['never', 'inactive', 'dead', 'up', 'gone', 'back', 'down'\];/);
});

test('every state has a colour of its own', () => {
  const colours = Object.values(STATES).map((s) => s.colour.toLowerCase());
  assert.equal(new Set(colours).size, colours.length);
});

test('the key shows every state, in the order of how much it matters', () => {
  assert.match(SOURCE,
    /export const KEY_ORDER = \['down', 'back', 'gone', 'up', 'dead', 'inactive', 'never'\];/);
  assert.match(SOURCE, /\.\.\.KEY_ORDER\.map\(\(key\) => el\('div', \{ class: 'net-key-row' \}/);
});

// ── Honest about what a probe is ───────────────────────────────

test('the panel says one probe is one site and many is an outage', () => {
  assert.match(SOURCE, /One going dark is one site; many in one area at once is an/);
  assert.match(SOURCE, /outage/);
});

test('and that the positions are blurred', () => {
  // RIPE blurs them on purpose, to protect the people hosting them. A dot
  // read as an address is a dot read wrong.
  assert.match(SOURCE, /Positions are blurred by RIPE/);
  assert.match(SOURCE, /blurred by RIPE`\)/);
});

test('an owner\'s description is shown as text, not markup', () => {
  // el() makes text nodes. A template literal into innerHTML would let a
  // stranger's description write into the page.
  assert.match(SOURCE, /probe\.description \? el\('div', \{\}, probe\.description\) : null/);
  assert.doesNotMatch(SOURCE, /innerHTML[^;]*description/);
});

test('the link to the probe is escaped and opens safely', () => {
  // On the graph window's own out-link now, which the window opens with
  // noopener -- one place that does it right rather than one per panel.
  assert.match(SOURCE, /link: `https:\/\/atlas\.ripe\.net\/probes\/\$\{encodeURIComponent\(probe\.id\)\}\/`/);
  const windows = readFileSync(new URL('../frontend/js/windows.js', import.meta.url), 'utf8');
  assert.match(windows, /class: 'win-out', href: link, target: '_blank', rel: 'noopener noreferrer'/);
});

// ── Asking ─────────────────────────────────────────────────────

test('it asks again when the map moves somewhere new', () => {
  assert.match(SOURCE, /map\.on\('moveend', debounce\(\(\) => \{ if \(enabled\) refresh\(\); \}/);
  assert.match(SOURCE, /if \(!force && covered\?\.contains\(view\)\) return;/);
});

test('and every few minutes while it is on, and not while it is off', () => {
  assert.match(SOURCE, /const REFRESH_MS = 3 \* 60 \* 1000;/);
  const at = SOURCE.indexOf('function toggle()');
  const block = SOURCE.slice(at, SOURCE.indexOf('\n}\n', at));
  assert.match(block, /timer = setInterval\(/);
  assert.match(block, /clearInterval\(timer\);/);
  // Nor while the tab is hidden.
  assert.match(block, /if \(!document\.hidden\) refresh\(\{ force: true \}\);/);
});

test('it is drawn on a canvas, so thousands of dots do not freeze a pan', () => {
  assert.match(SOURCE, /canvas = L\.canvas\(/);
  assert.match(SOURCE, /renderer: canvas,/);
});

// ── It is a tool like the others ───────────────────────────────

test('it is called what it was asked to be called', () => {
  assert.match(SOURCE, /'Internet connectivity'\)/);
});

test('it has a place in the dock, and is started with the map', () => {
  assert.match(HTML, /<div class="net-dock" id="connectivityDock"><\/div>/);
  assert.match(MAP, /import \{ initConnectivity \} from '\.\/connectivity\.js';/);
  assert.match(MAP, /initConnectivity\(map, \{ pickArea \}\);/);
});

test('and is styled, not left as bare buttons', () => {
  for (const rule of ['.net-toggle {', '.net-body {', '.net-window {',
                      '.net-country {', '.net-key {', '.net-note {']) {
    assert.ok(CSS.includes(rule), rule);
  }
});

test('a probe is clicked through a target wider than the dot', () => {
  // A steady probe is drawn three pixels across. Leaflet cancels a click if
  // the map moved at all, so missing one by a pixel pans the map instead.
  // The renderer's tolerance widens every dot's target at once -- one marker
  // per probe, where it used to be two, which matters now that every probe in
  // the fleet can be on the map together.
  assert.match(SOURCE, /const TOLERANCE = 7;/);
  assert.match(SOURCE, /canvas = L\.canvas\(\{ padding: 0\.4, tolerance: TOLERANCE \}\);/);
  assert.doesNotMatch(SOURCE, /HIT_RADIUS/);
  const drawn = block('function draw(data)');
  assert.equal((drawn.match(/L\.circleMarker\(/g) ?? []).length, 1);
  assert.match(drawn, /interactive: true,\s*\}\)\.on\('click', \(\) => openGraph\(probe\)\)/);
});

// ── Each probe's graph, like a seismograph's trace ─────────────

const block = (start) => {
  const at = SOURCE.indexOf(start);
  assert.ok(at >= 0, `${start} should exist`);
  return SOURCE.slice(at, SOURCE.indexOf('\n}\n', at));
};

test('clicking a probe opens its graph, the way clicking a station does', () => {
  assert.match(SOURCE, /\.on\('click', \(\) => openGraph\(probe\)\)/);
  assert.doesNotMatch(SOURCE, /bindPopup/);
});

test('and clicking it again closes it', () => {
  assert.match(block('function openGraph('), /if \(isOpen\(id\) && !redraw\) \{\s*closeWindow\(id\);\s*return;/);
});

test('it redraws itself every minute while it is open', () => {
  assert.match(SOURCE, /const GRAPH_REFRESH_MS = 60000;/);
  const open = block('function openGraph(');
  assert.match(open, /setInterval\(\(\) => \{[\s\S]*?fetchGraph\([\s\S]*?\{ quiet: true \}\)/);
  // One timer per window, never two.
  assert.ok(/stopTicking\(id\);\s*\n\s*ticking\.set\(id, setInterval/.test(open));
});

test('and stops when it is closed, or when the layer is switched off', () => {
  assert.match(block('function openGraph('), /onClose: \(\) => \{\s*graphs\.delete\(id\);\s*stopTicking\(id\);/);
  assert.match(block('function toggle()'), /closeAll\(isGraphWindow\);/);
  assert.match(block('function openGraph('), /if \(!isOpen\(id\)\) \{ stopTicking\(id\); return; \}/);
});

test('its windows are told apart from every other kind', () => {
  assert.equal(isGraphWindow('net:123'), true);
  assert.equal(isGraphWindow('trace:AM.R1F39'), false);
  assert.equal(isGraphWindow('cam:tulcea'), false);
});

test('a failed refresh keeps the graph that is there, and says so', () => {
  const fetchBlock = block('async function fetchGraph(');
  assert.match(fetchBlock, /if \(quiet && plot\.querySelector\('img'\)\)/);
  assert.match(fetchBlock, /not updating — \$\{err\.message\}/);
});

test('a slow answer cannot overwrite a newer one', () => {
  const fetchBlock = block('async function fetchGraph(');
  assert.match(fetchBlock, /if \(tokens\.get\(id\) !== token\) \{ URL\.revokeObjectURL\(blobUrl\); return; \}/);
});

test('each refresh hands its old picture back', () => {
  assert.match(block('async function fetchGraph('),
    /if \(previous && previous !== blobUrl\) URL\.revokeObjectURL\(previous\);/);
});

test('changing the span redraws the graphs already open, of both kinds', () => {
  const span = block('function setHistory(');
  assert.match(span, /for \(const \[id, what\] of \[\.\.\.graphs\.entries\(\)\]\)/);
  assert.match(span, /if \(what\.area\) openArea\(what\.area, \{ redraw: true, id \}\);/);
  assert.match(span, /else openGraph\(what, \{ redraw: true \}\);/);
});

test('the title bar says what the probe is doing and since when', () => {
  const said = whereSaid({ state: 'down', since: new Date(Date.now() - 2 * 3.6e6).toISOString(),
                           country: 'UA', asn: 15895 });
  assert.match(said, /^Went offline .* ago · UA · AS15895$/);
  assert.equal(whereSaid({ state: 'up', country: null, asn: null }), 'Online');
});

test('the note under it says how to read the lines', () => {
  const note = block('function graphNote(');
  assert.match(note, /online \(green\) and offline \(red\)/);
  assert.match(note, /round trip to k\.root-servers\.net/);
  assert.match(note, /lost /);
});

test('it looks like the seismograph windows', () => {
  // The same plot, waiting and live-stamp classes, so the two kinds of graph
  // read as one kind of thing.
  const open = block('function openGraph(');
  assert.match(open, /el\('div', \{ class: 'trace-plot' \}\)/);
  assert.match(open, /el\('div', \{ class: 'trace-wait' \}/);
  assert.match(open, /el\('div', \{ class: 'trace-live', 'data-live': '' \}/);
  assert.ok(CSS.includes('.net-span {'));
});

// ── A whole area's graph ───────────────────────────────────────

test('an area can be graphed by box or by points, in the map\'s own tool family', () => {
  // data-draw makes each light while armed, and Escape or a click elsewhere
  // puts it away like any other tool -- rather than private tools of its own.
  assert.match(SOURCE, /class: 'net-area', id: 'netArea', type: 'button', dataset: \{ draw: 'pick' \}/);
  assert.match(SOURCE, /id: 'netAreaPoints', type: 'button',\s*dataset: \{ draw: 'pickpoly' \}/);
  assert.match(SOURCE, /onclick: \(\) => armArea\('box'\)/);
  assert.match(SOURCE, /onclick: \(\) => armArea\('points'\)/);
});

test('it uses the box tool the map hands it, rather than importing the map', () => {
  // connectivity.js is loaded by map.js; importing back would be a cycle, and
  // would drag Leaflet into the panel's Node tests.
  assert.doesNotMatch(SOURCE, /from '\.\/map\.js'/);
  assert.match(SOURCE, /pickArea = tools\.pickArea \?\? null;/);
  assert.match(block('function armArea('), /pickArea\(\(got\) => openArea\(toArea\(got\)\), shape\)/);
});

test('graphing an area switches the layer on if it was off', () => {
  assert.match(block('function armArea('), /if \(!enabled\) toggle\(\);/);
});

test('the box stays on the map while its graph is open, and goes with it', () => {
  const open = block('function openArea(');
  // The shape itself when it was clicked out, the box when it was dragged.
  assert.match(open, /\? L\.polygon\(area\.corners, AREA_STYLE\)\s*: L\.rectangle\(area\.bounds, AREA_STYLE\)\)\.addTo\(map\)\);/);
  assert.match(open, /outlines\.get\(winId\)\?\.remove\(\);/);
});

test('area windows are graph windows, so switching the layer off closes them', () => {
  assert.equal(isGraphWindow('net:area:3'), true);
});

test('an area graph refreshes, but less often than one probe', () => {
  assert.match(SOURCE, /const AREA_REFRESH_MS = 5 \* 60 \* 1000;/);
  assert.match(block('function openArea('), /\}, AREA_REFRESH_MS\)\);/);
});

test('the edges sent are clamped to the globe', () => {
  const box = { getWest: () => -200, getSouth: () => -95, getEast: () => 190, getNorth: () => 91 };
  assert.deepEqual(edges(box), { west: -180, south: -90, east: 180, north: 90 });
});

test('the title bar reads the figures the backend sent with the picture', () => {
  const headers = new Map([['X-Name', encodeURIComponent('Житомирська область')],
                           ['X-Now', '68'], ['X-Low', '62'], ['X-Probes', '47']]);
  assert.equal(areaSaid(headers),
    'Житомирська область · now 68% · lowest 62% · 47 probes');
});

test('and leaves out what it was not told', () => {
  assert.equal(areaSaid(new Map([['X-Probes', '3']])), '3 probes');
  // Zero is a figure, not a missing one.
  assert.match(areaSaid(new Map([['X-Now', '0']])), /now 0%/);
});

test('it can be saved, as the very pixels on screen, mark on or off', () => {
  const saveBlock = block('async function saveArea(');
  // The bytes that arrived, kept -- not fetched back from the image's blob:
  // address, which the page's security policy does not let fetch read. That
  // was the first version, and it failed with "Failed to fetch".
  assert.match(saveBlock, /const blob = pictures\.get\(plot\);/);
  assert.doesNotMatch(saveBlock, /fetch\(/);
  assert.match(block('async function fetchArea('), /pictures\.set\(plot, Object\.assign\(blob/);
  // Named for the mark the picture actually carries.
  assert.match(saveBlock, /areaFileName\(name, historyHours, blob\.marked !== false\)/);
  assert.match(saveBlock, /savePicture\(/);
});

test('the save button waits until there is a picture to save', () => {
  assert.match(block('function openArea('), /class: 'net-save', type: 'button', disabled: true,/);
  assert.match(block('async function fetchArea('), /save\.disabled = false;/);
});

// ── Every probe, whatever its status ───────────────────────────

const BACKEND = readFileSync(new URL('../backend/connectivity.py', import.meta.url), 'utf8');

test('every state the backend can send has a look of its own', () => {
  // A state with no style would be drawn with nobody's colour -- or not at
  // all, which is the "data is missing" this change is about.
  const sent = BACKEND.match(/ALL_STATES = \(([^)]*)\)/)[1].match(/"(\w+)"/g)
    .map((q) => q.slice(1, -1));
  assert.deepEqual(new Set(Object.keys(STATES)), new Set(sent));
  assert.deepEqual(new Set(KEY_ORDER), new Set(sent));
});

test('the background states are quieter than the news', () => {
  for (const quiet of ['dead', 'inactive', 'never']) {
    assert.ok(STATES[quiet].radius < STATES.gone.radius, quiet);
  }
  // Abandoned probes are rings, so they are not read as a dot of anything.
  assert.equal(STATES.inactive.fill, 0);
  assert.equal(STATES.inactive.hollow, true);
});

test('the headline says what else is on the map', () => {
  const said = countLine(answer({ up: 40, dead: 6, inactive: 12, never: 2 }));
  assert.match(said, /also on the map: 6 offline over a week, 12 inactive, 2 never connected/);
  assert.doesNotMatch(countLine(answer({ up: 40 })), /also on the map/);
});

test('each key row is given its count', () => {
  assert.match(SOURCE, /el\('span', \{ class: 'net-key-n', dataset: \{ state: key \} \}, ''\)/);
  assert.match(block('function draw(data)'),
    /node\.textContent = n \? n\.toLocaleString\(\) : '';/);
});

test('an inactive probe is called what RIPE calls it', () => {
  assert.match(whereSaid({ state: 'inactive', status_name: 'Written Off' }), /^Written Off/);
  assert.match(whereSaid({ state: 'inactive' }), /^Inactive/);
  assert.match(whereSaid({ state: 'never' }), /^Never connected/);
});

// ── An area clicked out corner by corner ───────────────────────

test('corners go to the backend as lon,lat pairs', () => {
  assert.equal(cornersParam([{ lat: 50.1, lng: 28.2 }, { lat: 50.5, lng: 29.0 },
                             { lat: 51.0, lng: 28.4 }]),
               '28.20000,50.10000;29.00000,50.50000;28.40000,51.00000');
  assert.equal(cornersParam(null), '');
});

test('what the map hands back becomes one kind of area', () => {
  // Stand-ins for the two Leaflet calls toArea makes.
  globalThis.L = {
    latLng: (lat, lng) => ({ lat, lng }),
    latLngBounds: (points) => ({ points }),
  };
  const shape = toArea([{ lat: 1, lng: 2 }, { lat: 3, lng: 4 }, { lat: 5, lng: 0 }]);
  assert.equal(shape.corners.length, 3);
  assert.deepEqual(shape.corners[1], { lat: 3, lng: 4 });
  const box = { getWest: () => 0 };
  assert.deepEqual(toArea(box), { bounds: box, corners: null });
});

test('the shape is sent with the request', () => {
  assert.match(block('async function fetchArea('), /poly: cornersParam\(area\.corners\)/);
  assert.match(api, /\.\.\.\(poly \? \{ poly \} : \{\}\),/);
});

test('the map has a mode for clicking out corners', () => {
  assert.match(MAP, /pickpoly: 'Click each corner of the area/);
  assert.match(MAP, /if \(mode === 'pickpoly'\) \{ addCorner\(e\); return; \}/);
  assert.match(MAP, /if \(mode === 'pickpoly' && drawing\) \{ finishCorners\(\); return; \}/);
  // A double-click finishes the shape rather than zooming the map.
  assert.match(MAP, /mode === 'polygon' \|\| mode === 'pickpoly' \? 'disable' : 'enable'/);
});

test('a click back on the first corner finishes the shape', () => {
  const at = MAP.indexOf('function addCorner(');
  const corner = MAP.slice(at, MAP.indexOf('\n}\n', at));
  assert.match(corner, /points\.length >= 3/);
  assert.match(corner, /distanceTo\(e\.containerPoint\) <= CLOSE_PX\) \{\s*finishCorners\(\);/);
});

test('the two clicks a double-click begins with are not two corners', () => {
  const at = MAP.indexOf('function addCorner(');
  assert.match(MAP.slice(at, MAP.indexOf('\n}\n', at)),
    /distanceTo\(e\.containerPoint\) < 4\) return;/);
});

test('Backspace takes back the last corner', () => {
  assert.match(MAP, /e\.key === 'Backspace' && mode === 'pickpoly'/);
  assert.match(MAP, /drawing\.points\.pop\(\);/);
});

test('fewer than three corners is not an area', () => {
  const at = MAP.indexOf('function finishCorners(');
  assert.match(MAP.slice(at, MAP.indexOf('\n}\n', at)),
    /if \(points\.length >= 3\) done\?\.\(points\.slice\(\)\);/);
});

test('one function arms either tool', () => {
  assert.match(MAP, /export function pickArea\(done, shape = 'box'\)/);
  assert.match(MAP, /const wanted = shape === 'points' \? 'pickpoly' : 'pick';/);
});

test('a button coming up does not end a shape made of clicks', () => {
  // Every corner is a button coming up. Ending the shape there put the tool
  // away on the second corner and threw the shape away -- which had also been
  // quietly breaking the sidebar's own Polygon tool, the same way.
  assert.match(MAP, /function builtByClicking\(mode\) \{\s*return mode === 'polygon' \|\| mode === 'pickpoly';/);
  const at = MAP.indexOf('function finish(at)');
  assert.match(MAP.slice(at, at + 120), /if \(!drawing \|\| builtByClicking\(drawing\.mode\)\) return;/);
  const loose = MAP.indexOf('function looseEnd()');
  assert.match(MAP.slice(loose, loose + 120), /builtByClicking\(drawing\.mode\)/);
});

import { areaFileName } from '../frontend/js/connectivity.js';

test('the saved area graph is named for its mark', () => {
  assert.equal(areaFileName('Zhytomyr Oblast', 48, true), 'connectivity_zhytomyr-oblast_48h_kaldockhi.png');
  assert.equal(areaFileName('Zhytomyr Oblast', 48, false), 'connectivity_zhytomyr-oblast_48h.png');
  assert.equal(areaFileName('', 24, false), 'connectivity_area_24h.png');
});
