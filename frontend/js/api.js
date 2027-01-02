// Thin wrapper over the backend API.

async function request(path, { method = 'POST', body, raw = false } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const data = await res.json();
      if (data.detail) detail = data.detail;
    } catch { /* non-JSON error body */ }
    throw new Error(detail);
  }
  return raw ? res.blob() : res.json();
}

export const api = {
  config: () => request('/api/config', { method: 'GET' }),
  describeAoi: (aoi) => request('/api/aoi', { body: { aoi } }),
  search: (body) => request('/api/search', { body }),
  geocode: (q) => request(`/api/geocode?q=${encodeURIComponent(q)}`, { method: 'GET' }),
  weather: (lon, lat) => request(`/api/weather?lon=${lon}&lat=${lat}`, { method: 'GET' }),
  passes: (lon, lat) => request(`/api/passes?lon=${lon}&lat=${lat}`, { method: 'GET' }),
  connectivity: ({ west, south, east, north, hours }) => request(
    `/api/connectivity?${new URLSearchParams({
      west: west.toFixed(4), south: south.toFixed(4),
      east: east.toFixed(4), north: north.toFixed(4), hours,
    })}`, { method: 'GET' }),
  fires: ({ west, south, east, north, hours }) => request(
    `/api/fires?${new URLSearchParams({
      west: west.toFixed(4), south: south.toFixed(4),
      east: east.toFixed(4), north: north.toFixed(4), hours,
    })}`, { method: 'GET' }),
  vessels: ([west, south, east, north], source = 'digitraffic') => request(
    `/api/vessels?${new URLSearchParams({
      west: west.toFixed(4), south: south.toFixed(4),
      east: east.toFixed(4), north: north.toFixed(4), source,
    })}`, { method: 'GET' }),
  mtg: () => request('/api/mtg', { method: 'GET' }),
  tracker: () => request('/api/tracker', { method: 'GET' }),
  // Asked on its own, because the daemon can be started while the page is
  // open and the panel should be able to notice without a reload.
  ollama: () => request('/api/ollama', { method: 'GET' }),
  trackerDismiss: (id, restore = false) =>
    request('/api/tracker/dismiss', { body: { id, restore } }),
  // Names the Ollama model to read with; null lets the backend choose from
  // whatever is installed.
  copernicus: () => request('/api/copernicus', { method: 'GET' }),
  // {hours, days, end, every}: how long, ending when (empty for the newest
  // frame), and minutes between frames (0 for as often as fits).
  copernicusHistory: (layer, { hours = 48, days = 14, end = '', every = 0 } = {}) => request(
    `/api/copernicus/history?${new URLSearchParams({
      layer, hours, days, ...(end ? { end } : {}), ...(every ? { every } : {}),
    })}`, { method: 'GET' }),

  // Several passes as one animated GIF. Raw, because it comes back as
  // a file rather than as JSON with a data URL in it -- a dozen frames
  // base64'd through a JSON body is a third larger for no reason.
  animate: (body) => request('/api/animate', { body, raw: true }),

  quakes: ({ west, south, east, north, hours, minMagnitude }) => request(
    `/api/quakes?${new URLSearchParams({
      west: west.toFixed(4), south: south.toFixed(4),
      east: east.toFixed(4), north: north.toFixed(4),
      hours, min_magnitude: minMagnitude,
    })}`, { method: 'GET' }),
  seismographs: ({ west, south, east, north }) => request(
    `/api/seismographs?${new URLSearchParams({
      west: west.toFixed(4), south: south.toFixed(4),
      east: east.toFixed(4), north: north.toFixed(4),
    })}`, { method: 'GET' }),
  // No rectangle: the Raspberry Shakes are four named instruments rather than
  // an index, so there is nothing to query by area.
  shakes: () => request('/api/shake', { method: 'GET' }),
  // Every public Shake recording now in a rectangle, beyond the named ones.
  shakesNear: ({ west, south, east, north }) => request(
    `/api/shake/near?${new URLSearchParams({ west, south, east, north })}`, { method: 'GET' }),
  // A URL rather than a request: it goes straight into an <img src>.
  // A URL, for the same reason as the trace below. state and since are only
  // read by the demo build, so a synthetic probe's graph matches its dot.
  probeGraphUrl: ({ id, hours, state = '', since = '' }) =>
    `/api/connectivity/probe.png?${new URLSearchParams({
      id, hours, state, since: since ?? '',
    })}`,
  areaGraphUrl: ({ west, south, east, north, hours, poly = '', mark = true }) =>
    `/api/connectivity/area.png?${new URLSearchParams({
      west: west.toFixed(4), south: south.toFixed(4),
      east: east.toFixed(4), north: north.toFixed(4), hours,
      // A clicked-out shape's corners, when there are any. The four edges are
      // still sent, and are what RIPE is asked about; the shape is what is
      // counted.
      ...(poly ? { poly } : {}),
      ...(mark ? {} : { mark: '0' }),
    })}`,
  traceUrl: ({ network, station, channel, loc = '', minutes }) =>
    `/api/seismographs/trace.png?${new URLSearchParams({
      network, station, channel, loc, minutes,
    })}`,
  aisKey: (key) => request('/api/vessels/key', { body: { key } }),
  aisTest: () => request('/api/vessels/test', { body: {} }),
  probe: (body) => request('/api/probe', { body }),
  render: (body) => request('/api/render', { body }),
  sen2sr: () => request('/api/sen2sr', { method: 'GET' }),
  sen2srInstall: () => request('/api/sen2sr/install', { body: {} }),
  sr4rs: () => request('/api/sr4rs', { method: 'GET' }),
  changePlan: (body) => request('/api/change/plan', { body }),
  changeRun: (body) => request('/api/change/run', { body }),
  changeJob: () => request('/api/change/job', { method: 'GET' }),
  changeResult: (key, preset = 'Balanced') => request(
    `/api/change/result/${encodeURIComponent(key)}?preset=${encodeURIComponent(preset)}`,
    { method: 'GET' }),
  changeSaved: () => request('/api/change/saved', { method: 'GET' }),
  changeForget: (key) => request(`/api/change/saved/${encodeURIComponent(key)}`, { method: 'DELETE' }),
  sr4rsInstall: () => request('/api/sr4rs/install', { body: {} }),
  renderFile: (body) => request('/api/render?download=1', { body, raw: true }),
  // The province borders, for drawing a picture with no map tiles in it.
  // Asked for once, when somebody exports one -- see trackershot.js.
  trackerOutlines: () => request('/api/tracker/outlines', { method: 'GET' }),
};
