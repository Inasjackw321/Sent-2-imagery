// How far back an area loop looks, and when it ends.
//
// Meteosat stares, so its loop is a run of frames minutes apart. It used to
// be the last 48 hours and nothing else. Now it can be up to a fortnight, and
// it can end at any moment EUMETSAT still holds, such as last Tuesday's
// fire. A long loop is thinned to a frame every so many minutes, so a
// fortnight is a couple of hundred pictures rather than two thousand. The
// backend makes the same choice (copernicus.every_for). This file estimates
// it so the dialog can say what you will get before anything is fetched.
//
// A satellite that flies over gets the same dialog in days.

import { el } from './ui.js';

// The periods offered for a staring satellite, in hours.
export const STARING_PERIODS = [
  [6, '6 h'], [12, '12 h'], [24, '24 h'], [48, '2 days'],
  [72, '3 days'], [168, '7 days'], [336, '14 days'],
];
// And for a satellite that flies over, in days.
export const DAILY_PERIODS = [[3, '3 days'], [7, '7 days'], [14, '14 days'], [31, '31 days']];

// Minutes between frames. 0 means as often as fits.
export const EVERY_OPTIONS = [
  [0, 'Auto'], [10, '10 min'], [20, '20 min'], [30, '30 min'],
  [60, '1 h'], [180, '3 h'], [360, '6 h'],
];

// The same as the backend's.
export const MOST_FRAMES = 300;
export const MOST_HOURS = 336;
const EVERY_CHOICES = [10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 720, 1440];

/** Minutes between frames: the spacing asked for, or the finest that fits (see copernicus.every_for). */
export function everyFor(hours, step = 10, every = 0) {
  const base = Math.max(1, Math.round(step) || 10);
  const fits = (m) => (hours * 60) / m <= MOST_FRAMES;
  if (every) {
    const want = Math.max(base, Math.ceil(every / base) * base);
    if (fits(want)) return want;
  }
  for (const m of [base, ...EVERY_CHOICES]) {
    if (m >= base && m % base === 0 && fits(m)) return m;
  }
  return Math.max(base, Math.ceil((hours * 60) / MOST_FRAMES / base) * base);
}

/** "10 min", "1 h", "1 h 30 min". */
export function minutesSaid(m) {
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

/** A Date as the value a datetime-local input wants, read as UTC. */
export function toInput(when) {
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 16);
}

/** A datetime-local value, read as UTC, back to an ISO stamp. Empty for nothing. */
export function fromInput(value) {
  if (!value) return '';
  const d = new Date(`${value.length === 10 ? `${value}T00:00` : value}:00Z`);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().replace('.000Z', 'Z');
}

/** "9 Dec 14:00 UTC" for a staring frame, "9 Dec 2026" for a day. */
export function momentSaid(when, daily = false) {
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) return '';
  const day = d.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', timeZone: 'UTC', ...(daily ? { year: 'numeric' } : {}),
  });
  return daily ? day : `${day} ${d.toISOString().slice(11, 16)} UTC`;
}

/**
 * What a choice of period would fetch, worked out the way the backend will.
 * `choice` is {hours | days, end, every}. `layer` is {step, newest, oldest, daily}.
 * Returns {count, every, from, to, clipped, before} or {error}.
 */
export function periodPlan(choice, layer) {
  const newest = layer?.newest ? new Date(layer.newest) : null;
  if (!newest || Number.isNaN(newest.getTime())) return { error: 'This product has no frames listed.' };
  const oldest = layer.oldest ? new Date(layer.oldest) : null;
  let to = choice.end ? new Date(choice.end) : newest;
  if (Number.isNaN(to.getTime())) return { error: 'That is not a date and time.' };
  if (to > newest) to = newest;
  if (oldest && to < oldest) {
    return { error: `Held back to ${momentSaid(oldest, layer.daily)} and no further.`, before: true };
  }
  if (layer.daily) {
    const days = Math.max(1, Math.min(Math.round(choice.days ?? 14), 31));
    const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
    let from = new Date(end - (days - 1) * 86400000);
    let clipped = false;
    if (oldest) {
      const first = Date.UTC(oldest.getUTCFullYear(), oldest.getUTCMonth(), oldest.getUTCDate());
      if (from.getTime() < first) { from = new Date(first); clipped = true; }
    }
    const count = Math.round((end - from.getTime()) / 86400000) + 1;
    return { count, every: 1440, from, to: new Date(end), clipped };
  }
  const step = Math.max(1, layer.step ?? 10);
  // Onto the layer's own grid of frames, at or before the moment asked for.
  const behind = Math.ceil((newest - to) / (step * 60000));
  to = new Date(newest.getTime() - behind * step * 60000);
  const hours = Math.min(Math.max(choice.hours ?? 48, 0), MOST_HOURS);
  const every = everyFor(hours, step, choice.every ?? 0);
  let count = Math.floor((hours * 60) / every);
  let clipped = false;
  if (oldest) {
    const held = Math.floor((to - oldest) / (every * 60000)) + 1;
    if (held < count) { count = held; clipped = true; }
  }
  count = Math.max(0, Math.min(count, MOST_FRAMES));
  const from = new Date(to.getTime() - (count - 1) * every * 60000);
  return { count, every, from, to, clipped };
}

/** The line under the choices: what will be fetched. */
export function planSaid(plan, daily = false) {
  if (!plan) return '';
  if (plan.error) return plan.error;
  const frames = `${plan.count} ${daily ? 'day' : 'frame'}${plan.count === 1 ? '' : 's'}`;
  const spacing = daily ? '' : ` · a frame every ${minutesSaid(plan.every)}`;
  const range = `${momentSaid(plan.from, daily)} → ${momentSaid(plan.to, daily)}`;
  return `${frames}${spacing} · ${range}${plan.clipped ? ' · starts where the archive does' : ''}`;
}

/**
 * Ask how far back to look. Resolves to {hours | days, end, every} or null.
 * `layer` is {title, step, newest, oldest, daily}; `last` is the previous choice.
 */
export function choosePeriod(layer, last = null) {
  document.querySelector('.loop-period')?.remove();
  const daily = Boolean(layer.daily);
  const periods = daily ? DAILY_PERIODS : STARING_PERIODS;
  const choice = {
    hours: last?.hours ?? 48, days: last?.days ?? 14, end: last?.end ?? '', every: last?.every ?? 0,
  };
  const summary = el('div', { class: 'lp-summary' });
  const go = el('button', { class: 'btn btn-primary btn-sm', value: 'ok' }, 'Fetch');
  const say = () => {
    const plan = periodPlan(choice, layer);
    summary.textContent = planSaid(plan, daily);
    summary.classList.toggle('is-bad', Boolean(plan.error));
    go.disabled = Boolean(plan.error) || plan.count < 1;
  };

  const chips = periods.map(([value, label]) => {
    const on = value === (daily ? choice.days : choice.hours);
    return el('button', {
      type: 'button', class: `lp-chip${on ? ' is-on' : ''}`, 'data-value': String(value),
      onclick: (e) => {
        if (daily) choice.days = value; else choice.hours = value;
        for (const c of e.target.parentElement.children) c.classList.toggle('is-on', c === e.target);
        say();
      },
    }, label);
  });

  const newest = layer.newest ? new Date(layer.newest) : null;
  const oldest = layer.oldest ? new Date(layer.oldest) : null;
  const at = el('input', {
    type: daily ? 'date' : 'datetime-local', class: 'lp-at',
    value: choice.end ? toInput(choice.end).slice(0, daily ? 10 : 16) : '',
    max: newest ? toInput(newest).slice(0, daily ? 10 : 16) : null,
    min: oldest ? toInput(oldest).slice(0, daily ? 10 : 16) : null,
    disabled: !choice.end,
    oninput: (e) => { choice.end = fromInput(e.target.value); say(); },
  });
  const endNow = el('input', {
    type: 'radio', name: 'lpend', checked: !choice.end,
    onchange: () => { choice.end = ''; at.disabled = true; say(); },
  });
  const endAt = el('input', {
    type: 'radio', name: 'lpend', checked: Boolean(choice.end),
    onchange: () => {
      at.disabled = false;
      if (!at.value && newest) at.value = toInput(new Date(newest - 86400000)).slice(0, daily ? 10 : 16);
      choice.end = fromInput(at.value);
      at.focus();
      say();
    },
  });
  // A day back, as a button: the commonest step back from now.
  const nudge = (days) => el('button', {
    type: 'button', class: 'lp-nudge', title: `Move the end ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ${days < 0 ? 'earlier' : 'later'}`,
    onclick: () => {
      const from = choice.end ? new Date(choice.end) : newest;
      if (!from) return;
      let next = new Date(from.getTime() + days * 86400000);
      if (newest && next >= newest) {
        choice.end = '';
        endNow.checked = true;
        at.disabled = true;
      } else {
        if (oldest && next < oldest) next = oldest;
        choice.end = next.toISOString().replace('.000Z', 'Z');
        at.value = toInput(next).slice(0, daily ? 10 : 16);
        endAt.checked = true;
        at.disabled = false;
      }
      say();
    },
  }, days < 0 ? `−${-days} d` : `+${days} d`);

  const every = daily ? null : el('select', {
    class: 'lp-every',
    onchange: (e) => { choice.every = Number(e.target.value); say(); },
  }, ...EVERY_OPTIONS
    .filter(([m]) => m === 0 || m >= (layer.step ?? 10))
    .map(([m, label]) => el('option', { value: String(m), selected: m === choice.every }, label)));

  const held = oldest
    ? `Held back to ${momentSaid(oldest, daily)}.`
    : 'How far back it is held is not listed, so frames it no longer has are skipped.';

  const box = el('dialog', { class: 'gif-box loop-period' },
    el('form', { method: 'dialog' },
      el('h3', {}, `Look back · ${layer.title ?? 'live product'}`),
      el('p', {}, daily
        ? 'One picture a day, every pass that day, over the box you drew.'
        : 'Every frame over the box you drew, played as a loop. Long periods are '
          + 'thinned to fewer frames so they stay quick to fetch.'),
      el('div', { class: 'lp-label' }, 'How long'),
      el('div', { class: 'lp-chips' }, ...chips),
      el('div', { class: 'lp-label' }, 'Ending'),
      el('div', { class: 'lp-end' },
        el('label', { class: 'gif-speed' }, endNow, daily ? 'Today' : 'Now (newest frame)'),
        el('label', { class: 'gif-speed' }, endAt, 'At', at, daily ? '' : el('small', {}, 'UTC')),
        nudge(-1), nudge(1)),
      every ? el('div', { class: 'lp-label' }, 'A frame every') : null,
      every,
      el('div', { class: 'lp-held' }, held),
      summary,
      el('div', { class: 'row' },
        el('button', { class: 'btn btn-ghost btn-sm', value: 'cancel', formnovalidate: true }, 'Cancel'),
        go)));
  document.body.append(box);
  say();
  return new Promise((resolve) => {
    box.addEventListener('close', () => {
      const ok = box.returnValue === 'ok';
      box.remove();
      resolve(ok ? { ...choice } : null);
    });
    box.showModal();
    go.focus();
  });
}
