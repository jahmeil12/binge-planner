'use strict';

/* =====================================================================
   Binge Planner – CS318 Assignment 3
   Flow:  search form  -> GET /search/shows?q=...        (request 1)
          pick a show  -> GET /shows/{id}/episodes       (request 2)
          season boxes / days input -> recalculate -> update DOM + Canvas
   Data: TVmaze API (https://www.tvmaze.com/api)
   ===================================================================== */

const API_BASE = 'https://api.tvmaze.com';
const REQUEST_TIMEOUT_MS = 10000;
const HEAVY_DAY_MINUTES = 240;      // warn above 4 hours per day

/* ---------- Application state ---------- */
const state = {
  selectedShow: null,        // show object chosen from the search results
  episodesShowId: null,      // id the loaded episodes belong to
  seasons: [],               // [{ number, count, minutes, estimated, unknown, unaired }]
  episodes: [],              // normalised episodes for the selected show
  includedSeasons: new Set(),
  days: 7,
  searchToken: 0,            // newer request wins; older responses are ignored
  episodesToken: 0,
  searchController: null,
  episodesController: null,
  lastQuery: ''
};

/* Optional demo switch: ?simulate=search or ?simulate=episodes makes the
   first matching request fail so the error + retry flow can be shown. */
const simulateParam = new URLSearchParams(window.location.search).get('simulate');
const pendingSimulations = new Set(
  ['search', 'episodes'].filter(name => name === simulateParam)
);

/* ---------- Element lookups ---------- */
const $ = id => document.getElementById(id);
const els = {
  searchForm: $('search-form'),
  searchInput: $('search-input'),
  searchButton: $('search-button'),
  searchError: $('search-error'),
  searchFeedback: $('search-feedback'),
  resultsWrap: $('results-wrap'),
  resultsHeading: $('results-heading'),
  results: $('results'),
  planner: $('planner'),
  plannerHeading: $('planner-heading'),
  showDetail: $('show-detail'),
  episodesFeedback: $('episodes-feedback'),
  controlsBlock: $('controls-block'),
  planHeading: $('plan-heading'),
  planForm: $('plan-form'),
  seasonOptions: $('season-options'),
  selectAll: $('select-all'),
  selectNone: $('select-none'),
  daysInput: $('days-input'),
  daysError: $('days-error'),
  planSummary: $('plan-summary'),
  statEpisodes: $('stat-episodes'),
  statTotal: $('stat-total'),
  statPerDay: $('stat-perday'),
  statFinish: $('stat-finish'),
  dataNote: $('data-note'),
  resultsBlock: $('results-block'),
  chart: $('season-chart'),
  chartWrap: $('chart-wrap'),
  chartText: $('chart-text'),
  seasonTable: $('season-table'),
  episodeTable: $('episode-table')
};

/* =====================================================================
   Small helpers
   ===================================================================== */

/** TVmaze descriptions are HTML. Convert to plain text so we never inject markup. */
function htmlToText(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatDuration(totalMinutes) {
  const mins = Math.round(totalMinutes);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h} h`;
  return `${h} h ${m} min`;
}

function formatRuntime(minutes) {
  return minutes === null || minutes === undefined ? '–' : `${minutes} min`;
}

/** [1,2,3,5] -> "1–3, 5" */
function formatSeasonList(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b);
  const parts = [];
  let start = null, prev = null;
  for (const n of sorted) {
    if (start === null) { start = prev = n; continue; }
    if (n === prev + 1) { prev = n; continue; }
    parts.push(start === prev ? `${start}` : `${start}–${prev}`);
    start = prev = n;
  }
  if (start !== null) parts.push(start === prev ? `${start}` : `${start}–${prev}`);
  return parts.join(', ');
}

function showYear(show) {
  return show.premiered ? show.premiered.slice(0, 4) : 'Year unknown';
}

function pad2(n) { return String(n).padStart(2, '0'); }

/* =====================================================================
   Feedback messages (loading / empty / error with retry)
   ===================================================================== */

function showLoading(container, message) {
  container.replaceChildren();
  const box = el('div', 'alert alert-secondary d-flex align-items-center gap-3');
  box.setAttribute('role', 'status');
  const spinner = el('span', 'spinner-border spinner-border-sm');
  spinner.setAttribute('aria-hidden', 'true');
  box.append(spinner, el('span', '', message));
  container.append(box);
}

function showMessage(container, kind, title, detail) {
  container.replaceChildren();
  const box = el('div', `alert alert-${kind}`);
  box.setAttribute('role', kind === 'danger' ? 'alert' : 'status');
  box.append(el('strong', '', title));
  if (detail) box.append(document.createTextNode(' '), el('span', '', detail));
  container.append(box);
  return box;
}

function showError(container, message, onRetry) {
  const box = showMessage(container, 'danger', 'Something went wrong.', message);
  const retry = el('button', 'btn btn-sm btn-outline-danger ms-sm-3 mt-2 mt-sm-0', 'Try again');
  retry.type = 'button';
  retry.addEventListener('click', () => {
    container.focus();          // keep keyboard focus in a sensible place
    onRetry();
  });
  box.append(retry);
}

function describeError(err) {
  if (err.kind === 'simulated') return 'This is a simulated failure for the demo. Press “Try again” to send the request properly.';
  if (err.kind === 'timeout') return 'TVmaze took too long to answer.';
  if (err.status === 429) return 'TVmaze is getting too many requests right now. Wait a few seconds and try again.';
  if (err.status === 404) return 'TVmaze could not find that information.';
  if (err.status >= 500) return 'TVmaze is having trouble at the moment.';
  if (err.status) return `TVmaze answered with an unexpected error (HTTP ${err.status}).`;
  return 'The request could not be completed. Check your internet connection.';
}

/* =====================================================================
   API layer
   ===================================================================== */

/** fetch() + timeout + status check + JSON parsing. */
async function requestJson(url, controller) {
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    return await response.json();
  } catch (err) {
    if (timedOut) { const e = new Error('timeout'); e.kind = 'timeout'; throw e; }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function consumeSimulation(name) {
  if (!pendingSimulations.has(name)) return;
  pendingSimulations.delete(name);
  const err = new Error('simulated');
  err.kind = 'simulated';
  throw err;
}

/* =====================================================================
   REQUEST 1 – search by title
   ===================================================================== */

async function runSearch(query) {
  const token = ++state.searchToken;               // newest search wins
  if (state.searchController) state.searchController.abort();
  const controller = state.searchController = new AbortController();
  state.lastQuery = query;

  els.resultsWrap.hidden = true;
  els.results.replaceChildren();
  showLoading(els.searchFeedback, `Searching TVmaze for “${query}”…`);
  els.searchButton.disabled = true;

  try {
    consumeSimulation('search');
    const url = `${API_BASE}/search/shows?q=${encodeURIComponent(query)}`;
    const data = await requestJson(url, controller);
    if (token !== state.searchToken) return;       // a newer search replaced this one

    // Each item looks like { score, show: { id, name, ... } }
    const shows = Array.isArray(data)
      ? data.map(item => item && item.show).filter(show => show && Number.isInteger(show.id) && show.name)
      : [];

    if (shows.length === 0) {
      showMessage(els.searchFeedback, 'warning', `No shows found for “${query}”.`,
        'Check the spelling or try a shorter title.');
      return;
    }

    els.searchFeedback.replaceChildren();
    renderResults(shows, query);
  } catch (err) {
    if (token !== state.searchToken) return;       // ignore aborted / outdated requests
    showError(els.searchFeedback, describeError(err), () => runSearch(query));
  } finally {
    if (token === state.searchToken) els.searchButton.disabled = false;
  }
}

function renderResults(shows, query) {
  els.results.replaceChildren();
  els.resultsHeading.textContent = `${shows.length} result${shows.length === 1 ? '' : 's'} for “${query}”`;

  for (const show of shows) {
    const item = el('li');
    const card = el('article', 'result-card');
    card.dataset.showId = show.id;
    if (state.selectedShow && state.selectedShow.id === show.id) card.classList.add('is-selected');

    const body = el('div', 'result-body');
    body.append(el('h4', 'result-title', show.name));

    const meta = el('p', 'result-meta');
    const genres = Array.isArray(show.genres) ? show.genres : [];
    const network = (show.network && show.network.name) || (show.webChannel && show.webChannel.name);
    const line1 = [showYear(show), show.language || 'Language unknown', show.status].filter(Boolean).join(' · ');
    meta.append(line1);
    if (network) meta.append(document.createElement('br'), network);
    body.append(meta);

    const tags = el('p', 'result-meta');
    if (genres.length) genres.forEach(g => tags.append(el('span', 'tag', g)));
    else tags.append(el('span', 'tag', 'No genre listed'));
    body.append(tags);

    const button = el('button', 'btn btn-primary btn-sm', 'Plan this show');
    button.type = 'button';
    button.setAttribute('aria-label', `Plan ${show.name} (${showYear(show)})`);
    button.addEventListener('click', () => selectShow(show));
    body.append(button);

    card.append(makePoster(show, ''), body);
    item.append(card);
    els.results.append(item);
  }

  els.resultsWrap.hidden = false;
}

function makePoster(show, extraClass) {
  const src = show.image && (show.image.medium || show.image.original);
  const makeFallback = () => {
    const fb = el('div', `poster-fallback ${extraClass}`.trim(), 'No image available');
    fb.setAttribute('aria-hidden', 'true');
    return fb;
  };
  if (!src) return makeFallback();
  const img = el('img', `poster ${extraClass}`.trim());
  img.src = src.replace(/^http:\/\//, 'https://');
  img.alt = `Poster for ${show.name}`;
  img.loading = 'lazy';
  img.addEventListener('error', () => img.replaceWith(makeFallback()), { once: true });
  return img;
}

/* =====================================================================
   REQUEST 2 – episodes for the selected show
   ===================================================================== */

function selectShow(show) {
  state.selectedShow = show;
  state.episodesShowId = null;
  state.seasons = [];
  state.episodes = [];
  state.includedSeasons = new Set();

  // highlight the chosen card
  els.results.querySelectorAll('.result-card').forEach(card => {
    card.classList.toggle('is-selected', Number(card.dataset.showId) === show.id);
  });

  renderShowDetail(show);
  els.planner.hidden = false;
  els.plannerHeading.focus();
  els.plannerHeading.scrollIntoView({ block: 'start' });
  loadEpisodes(show, false);
}

function renderShowDetail(show) {
  els.showDetail.replaceChildren();
  const top = el('div', 'detail-top');
  top.append(makePoster(show, 'poster-lg'));

  const info = el('div');
  info.append(el('h3', 'detail-title', show.name));
  const list = el('ul', 'detail-meta');
  const rating = show.rating && typeof show.rating.average === 'number' ? `${show.rating.average} / 10` : 'Not rated';
  const runtime = show.runtime || show.averageRuntime;
  [
    `Premiered: ${show.premiered || 'unknown'}`,
    `Language: ${show.language || 'unknown'}`,
    `Status: ${show.status || 'unknown'}`,
    `Typical episode: ${runtime ? runtime + ' min' : 'unknown'}`,
    `Rating: ${rating}`
  ].forEach(text => list.append(el('li', '', text)));
  info.append(list);
  top.append(info);

  const summary = htmlToText(show.summary);
  els.showDetail.append(top, el('p', 'detail-summary', summary || 'No summary available for this show.'));
}

async function loadEpisodes(show, restoreFocus) {
  const token = ++state.episodesToken;
  if (state.episodesController) state.episodesController.abort();
  const controller = state.episodesController = new AbortController();

  els.controlsBlock.hidden = true;
  els.resultsBlock.hidden = true;
  showLoading(els.episodesFeedback, `Loading episodes for ${show.name}…`);

  try {
    consumeSimulation('episodes');
    const url = `${API_BASE}/shows/${show.id}/episodes`;
    const data = await requestJson(url, controller);

    // Only use this response if it still belongs to the show on screen.
    if (token !== state.episodesToken || !state.selectedShow || state.selectedShow.id !== show.id) return;
    if (!Array.isArray(data)) throw new Error('Unexpected response');

    state.episodesShowId = show.id;
    state.episodes = data.filter(ep => ep && Number.isInteger(ep.season)).map(ep => normaliseEpisode(ep, show));

    if (state.episodes.length === 0) {
      showMessage(els.episodesFeedback, 'warning', 'No episodes are listed for this show yet.',
        'Try another show from the results.');
      return;
    }

    els.episodesFeedback.replaceChildren();
    buildSeasons();
    state.includedSeasons = new Set(state.seasons.map(s => s.number));
    renderSeasonOptions();
    els.controlsBlock.hidden = false;
    els.resultsBlock.hidden = false;
    updatePlan();
    if (restoreFocus) els.planHeading.focus();
  } catch (err) {
    if (token !== state.episodesToken) return;
    showError(els.episodesFeedback, describeError(err), () => loadEpisodes(show, true));
  }
}

/** Keep only the fields we use and fill gaps in the data. */
function normaliseEpisode(ep, show) {
  const own = Number.isFinite(ep.runtime) && ep.runtime > 0 ? ep.runtime : null;
  const fallback = show.averageRuntime || show.runtime || null;
  const airTime = ep.airstamp ? Date.parse(ep.airstamp) : (ep.airdate ? Date.parse(ep.airdate) : NaN);
  return {
    id: ep.id,
    season: ep.season,
    number: Number.isInteger(ep.number) ? ep.number : null,
    name: ep.name || 'Untitled episode',
    airdate: ep.airdate || null,
    minutes: own !== null ? own : fallback,        // null = we really do not know
    estimated: own === null && fallback !== null,  // runtime borrowed from the show average
    unaired: Number.isFinite(airTime) && airTime > Date.now()
  };
}

/** Group episodes into seasons with totals. */
function buildSeasons() {
  const bySeason = new Map();
  for (const ep of state.episodes) {
    if (!bySeason.has(ep.season)) {
      bySeason.set(ep.season, { number: ep.season, count: 0, minutes: 0, estimated: 0, unknown: 0, unaired: 0 });
    }
    const s = bySeason.get(ep.season);
    s.count += 1;
    if (ep.minutes === null) s.unknown += 1; else s.minutes += ep.minutes;
    if (ep.estimated) s.estimated += 1;
    if (ep.unaired) s.unaired += 1;
  }
  state.seasons = [...bySeason.values()].sort((a, b) => a.number - b.number);
}

/* =====================================================================
   Feature: viewing plan (season filter + runtime + minutes per day)
   ===================================================================== */

function renderSeasonOptions() {
  els.seasonOptions.replaceChildren();
  for (const season of state.seasons) {
    const wrap = el('div', 'form-check');
    const input = el('input', 'form-check-input');
    input.type = 'checkbox';
    input.id = `season-${season.number}`;
    input.value = season.number;
    input.checked = state.includedSeasons.has(season.number);
    const label = el('label', 'form-check-label', `Season ${season.number} `);
    label.htmlFor = input.id;
    label.append(el('span', 'text-body-secondary', `(${season.count} ep)`));
    wrap.append(input, label);
    els.seasonOptions.append(wrap);
  }
}

function readDays() {
  const raw = els.daysInput.value.trim();
  const value = Number(raw);
  if (raw === '' || !Number.isInteger(value) || value < 1 || value > 365) return null;
  return value;
}

/** Recalculate everything that depends on the season boxes or the days input. */
function updatePlan() {
  if (!state.seasons.length) return;

  const included = state.seasons.filter(s => state.includedSeasons.has(s.number));
  const episodeCount = included.reduce((sum, s) => sum + s.count, 0);
  const totalMinutes = included.reduce((sum, s) => sum + s.minutes, 0);
  const estimated = included.reduce((sum, s) => sum + s.estimated, 0);
  const unknown = included.reduce((sum, s) => sum + s.unknown, 0);
  const unaired = included.reduce((sum, s) => sum + s.unaired, 0);
  const days = readDays();
  const show = state.selectedShow;

  // days input validation
  const daysValid = days !== null;
  els.daysInput.classList.toggle('is-invalid', !daysValid);
  els.daysInput.setAttribute('aria-invalid', String(!daysValid));
  els.daysError.hidden = daysValid;
  els.daysError.textContent = daysValid ? '' : 'Enter a whole number of days from 1 to 365.';
  if (daysValid) state.days = days;

  // headline numbers
  els.statEpisodes.textContent = String(episodeCount);
  els.statTotal.textContent = formatDuration(totalMinutes);

  let summary;
  if (included.length === 0) {
    els.statPerDay.textContent = '–';
    els.statFinish.textContent = '–';
    summary = 'Select at least one season to see your plan.';
  } else {
    const seasonText = `${included.length === 1 ? 'Season' : 'Seasons'} ${formatSeasonList(included.map(s => s.number))}`;
    summary = `${seasonText} of ${show.name}: ${episodeCount} episode${episodeCount === 1 ? '' : 's'}, ${formatDuration(totalMinutes)} in total.`;
    if (daysValid) {
      const perDay = totalMinutes / days;
      const lastDay = new Date();
      lastDay.setDate(lastDay.getDate() + days - 1);
      const lastDayText = lastDay.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      els.statPerDay.textContent = formatDuration(perDay);
      els.statFinish.textContent = lastDayText;
      summary += ` Finishing in ${days} day${days === 1 ? '' : 's'} means about ${formatDuration(perDay)} a day (roughly ${(episodeCount / days).toFixed(1)} episodes), with your last viewing day on ${lastDayText}.`;
      if (perDay > HEAVY_DAY_MINUTES) summary += ' That is more than 4 hours a day – you may want more days.';
    } else {
      els.statPerDay.textContent = '–';
      els.statFinish.textContent = '–';
      summary += ' Enter a valid number of days to see the daily time.';
    }
  }
  els.planSummary.textContent = summary;

  // notes about missing / estimated data
  const notes = [];
  if (estimated) notes.push(`${estimated} episode${estimated === 1 ? ' has' : 's have'} no runtime listed, so the show’s typical length was used.`);
  if (unknown) notes.push(`${unknown} episode${unknown === 1 ? ' has' : 's have'} no runtime at all and ${unknown === 1 ? 'is' : 'are'} not counted in the total.`);
  if (unaired) notes.push(`${unaired} episode${unaired === 1 ? ' has' : 's have'} not aired yet.`);
  els.dataNote.textContent = notes.join(' ');

  renderSeasonTable();
  renderEpisodeTable(included);
  drawChart();
}

function renderSeasonTable() {
  els.seasonTable.replaceChildren();
  for (const s of state.seasons) {
    const on = state.includedSeasons.has(s.number);
    const row = el('tr', on ? '' : 'row-off');
    const th = el('th', '', `Season ${s.number}`);
    th.scope = 'row';
    row.append(
      th,
      el('td', 'text-end', String(s.count)),
      el('td', 'text-end', formatDuration(s.minutes)),
      (() => { const td = el('td'); td.append(el('span', `badge ${on ? 'badge-in' : 'badge-out'}`, on ? 'Yes' : 'No')); return td; })()
    );
    els.seasonTable.append(row);
  }

  // text equivalent for the canvas (read by screen readers)
  const parts = state.seasons.map(s => `Season ${s.number}: ${(s.minutes / 60).toFixed(1)} hours${state.includedSeasons.has(s.number) ? ', included' : ', not included'}`);
  els.chartText.textContent = `Bar chart of hours per season for ${state.selectedShow.name}. ${parts.join('; ')}.`;
}

function renderEpisodeTable(includedSeasons) {
  const numbers = new Set(includedSeasons.map(s => s.number));
  const fragment = document.createDocumentFragment();
  let rowCount = 0;
  for (const ep of state.episodes) {
    if (!numbers.has(ep.season)) continue;
    rowCount += 1;
    const row = document.createElement('tr');
    row.append(
      el('td', 'text-nowrap', `S${pad2(ep.season)}E${ep.number === null ? '–' : pad2(ep.number)}`),
      el('td', '', ep.name),
      el('td', 'text-nowrap', ep.airdate || 'TBA'),
      el('td', 'text-end text-nowrap', ep.minutes === null ? '–' : `${ep.minutes} min${ep.estimated ? '*' : ''}`)
    );
    fragment.append(row);
  }
  els.episodeTable.replaceChildren(fragment);
  if (rowCount === 0) {
    const row = document.createElement('tr');
    const td = el('td', 'text-center text-body-secondary py-3', 'No seasons selected.');
    td.colSpan = 4;
    row.append(td);
    els.episodeTable.append(row);
  }
}

/* =====================================================================
   Canvas bar chart – hours per season, bars coloured by "in plan"
   Redraws when: the season boxes change, a show loads, or the window resizes.
   ===================================================================== */

function niceStep(max, targetTicks) {
  const rough = max / targetTicks;
  const pow = Math.pow(10, Math.floor(Math.log10(rough)));
  const frac = rough / pow;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return nice * pow;
}

function drawChart() {
  const canvas = els.chart;
  if (!state.seasons.length || els.resultsBlock.hidden) return;

  const styles = getComputedStyle(document.documentElement);
  const colorOn = styles.getPropertyValue('--bp-accent').trim() || '#0f6b6b';
  const colorOff = styles.getPropertyValue('--bp-bar-off').trim() || '#c5c9cf';
  const colorInk = styles.getPropertyValue('--bp-ink').trim() || '#1b2430';

  const cssWidth = Math.max(260, els.chartWrap.clientWidth);
  const cssHeight = cssWidth < 480 ? 240 : 300;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(cssWidth * dpr);
  canvas.height = Math.round(cssHeight * dpr);
  canvas.style.height = `${cssHeight}px`;

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);
  ctx.font = '12px system-ui, sans-serif';

  const hours = state.seasons.map(s => s.minutes / 60);
  const maxHours = Math.max(...hours, 1);
  const step = niceStep(maxHours, 4);
  const yMax = Math.ceil(maxHours / step) * step;

  const pad = { left: 40, right: 8, top: 22, bottom: 40 };
  const plotW = cssWidth - pad.left - pad.right;
  const plotH = cssHeight - pad.top - pad.bottom;
  const yFor = value => pad.top + plotH - (value / yMax) * plotH;

  // grid + y axis labels
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.lineWidth = 1;
  for (let v = 0; v <= yMax + step / 2; v += step) {
    const y = Math.round(yFor(v)) + 0.5;
    ctx.strokeStyle = v === 0 ? colorInk : '#e3dfd5';
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(cssWidth - pad.right, y); ctx.stroke();
    ctx.fillStyle = '#4a5463';
    ctx.fillText(String(Math.round(v * 10) / 10), pad.left - 6, y);
  }

  // bars
  const n = state.seasons.length;
  const slot = plotW / n;
  const barW = Math.max(3, slot * 0.7);
  const labelEvery = Math.max(1, Math.ceil(24 / slot));    // thin out labels on crowded charts
  const showValues = slot >= 34;

  state.seasons.forEach((season, i) => {
    const on = state.includedSeasons.has(season.number);
    const x = pad.left + i * slot + (slot - barW) / 2;
    const top = yFor(hours[i]);
    ctx.fillStyle = on ? colorOn : colorOff;
    ctx.fillRect(x, top, barW, pad.top + plotH - top);

    ctx.textAlign = 'center';
    if (showValues && hours[i] > 0) {
      ctx.textBaseline = 'bottom';
      ctx.fillStyle = on ? colorInk : '#6b7380';
      ctx.fillText(hours[i].toFixed(1), x + barW / 2, top - 3);
    }
    if (i % labelEvery === 0) {
      ctx.textBaseline = 'top';
      ctx.fillStyle = on ? colorInk : '#6b7380';
      ctx.font = on ? 'bold 12px system-ui, sans-serif' : '12px system-ui, sans-serif';
      ctx.fillText(String(season.number), x + barW / 2, pad.top + plotH + 6);
      ctx.font = '12px system-ui, sans-serif';
    }
  });

  // x axis title
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = '#4a5463';
  ctx.fillText('Season', pad.left + plotW / 2, cssHeight - 4);
}

/* =====================================================================
   Event wiring
   ===================================================================== */

els.searchForm.addEventListener('submit', event => {
  event.preventDefault();
  const query = els.searchInput.value.trim();
  if (query.length === 0) {
    els.searchError.textContent = 'Type a show title before searching.';
    els.searchError.hidden = false;
    els.searchInput.setAttribute('aria-invalid', 'true');
    els.searchInput.focus();
    return;
  }
  els.searchError.hidden = true;
  els.searchError.textContent = '';
  els.searchInput.removeAttribute('aria-invalid');
  runSearch(query);
});

els.planForm.addEventListener('submit', event => event.preventDefault());

els.seasonOptions.addEventListener('change', event => {
  const box = event.target;
  if (!(box instanceof HTMLInputElement) || box.type !== 'checkbox') return;
  const number = Number(box.value);
  if (box.checked) state.includedSeasons.add(number); else state.includedSeasons.delete(number);
  updatePlan();
});

els.selectAll.addEventListener('click', () => {
  state.includedSeasons = new Set(state.seasons.map(s => s.number));
  els.seasonOptions.querySelectorAll('input').forEach(i => { i.checked = true; });
  updatePlan();
});

els.selectNone.addEventListener('click', () => {
  state.includedSeasons = new Set();
  els.seasonOptions.querySelectorAll('input').forEach(i => { i.checked = false; });
  updatePlan();
});

els.daysInput.addEventListener('input', updatePlan);

// Redraw the canvas when its container changes width (rotate phone, resize window)
if ('ResizeObserver' in window) {
  let lastWidth = 0;
  new ResizeObserver(entries => {
    const width = Math.round(entries[0].contentRect.width);
    if (width !== lastWidth) { lastWidth = width; drawChart(); }
  }).observe(els.chartWrap);
} else {
  window.addEventListener('resize', drawChart);
}
