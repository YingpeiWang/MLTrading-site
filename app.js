import { BacktestExplorer } from './backtest.js';
import { DEFAULT_SETTINGS, importCsv, runLocalResearch, todayIso } from './engine.js';

const $ = id => document.getElementById(id);
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const shareCount = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const pct = value => new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 }).format(value);
const ALLOC_COLORS = ['#9ef0d4', '#7ab8ff', '#ffd18a', '#c7b5ff', '#ff9eb5', '#8de4ff', '#f7b267'];

function readStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

const savedBook = readStorage('equity-positions', null);
let book = Object.assign(Object.create(null), savedBook);
const csvHistories = readStorage('equity-histories', {});
const histories = Object.assign(Object.create(null), csvHistories);
const snapshotIds = Object.create(null);

let staticMode = false;
let bundledMarketData = null;
let defaultPositions = { ...DEFAULT_SETTINGS.positions };
let optimizerDefaults = { ...DEFAULT_SETTINGS.optimization };
const savedBackend = readStorage('mltrading-data-backend', {});
const queryApiUrl = new URLSearchParams(location.search).get('api');
let dataBackend = {
  url: (queryApiUrl || savedBackend.url || '').replace(/\/+$/, ''),
  token: savedBackend.token || '',
  feed: savedBackend.feed === 'iex' ? 'iex' : 'sip',
  backfill: savedBackend.backfill !== false,
};
let active = Object.hasOwn(book, 'GOOG') ? 'GOOG' : Object.keys(book)[0] || 'GOOG';
let demo = new URLSearchParams(location.search).get('demo') === '1';
let historyRevision = 0;
let researchRequest;
let proposalTimer;
let chart = [];
let chartHoverIdx = null;
let chartGeom = null;
let chartSessions = 252;
let latestPositions = [];

const backtestExplorer = new BacktestExplorer($('backtest-root'));

const demoButton = document.createElement('button');
demoButton.type = 'button';
demoButton.className = 'btn-secondary';
demoButton.textContent = demo ? 'Return to my data' : 'Try sample data';
$('run').before(demoButton);
demoButton.onclick = () => {
  demo = !demo;
  demoButton.textContent = demo ? 'Return to my data' : 'Try sample data';
  render();
  if (!demo && !staticMode && location.protocol !== 'file:') loadAlpaca();
};

function setupTabs(list, select) {
  list.onclick = event => {
    if (event.target.matches('[role="tab"]')) select(event.target);
  };
  list.onkeydown = event => {
    const tabs = [...list.children];
    const index = tabs.indexOf(event.target);
    if (index < 0) return;
    const next = {
      ArrowLeft: (index - 1 + tabs.length) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    tabs[next].focus();
    select(tabs[next]);
  };
}

function markSelected(list, selected) {
  for (const tab of list.children) {
    const current = tab === selected;
    tab.setAttribute('aria-selected', String(current));
    tab.tabIndex = current ? 0 : -1;
  }
}

function showView(tab) {
  const list = $('desk-tabs');
  markSelected(list, tab);
  for (const button of list.children) {
    $(button.getAttribute('aria-controls')).hidden = button !== tab;
  }
  if (tab.id === 'tab-research') plot(chart);
  if (tab.id === 'tab-backtest') backtestExplorer.drawAllCharts();
}

function syncStockTabs() {
  const list = $('stock-tabs');
  const symbols = Object.keys(book);
  const tabs = [...list.children];
  if (tabs.length !== symbols.length || tabs.some((tab, index) => tab.dataset.ticker !== symbols[index])) {
    list.replaceChildren(...symbols.map((symbol, index) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.id = 'stock-tab-' + index;
      tab.dataset.ticker = symbol;
      tab.textContent = symbol;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', 'stock-research');
      return tab;
    }));
  }
  const selected = [...list.children].find(tab => tab.dataset.ticker === active);
  markSelected(list, selected);
  $('csv-hint').textContent = 'Date, Adj Close (or Close). With no Ticker column, imports to ' + active + '.';
  if (selected) $('stock-research').setAttribute('aria-labelledby', selected.id);
}

function openStock(symbol) {
  if (active !== symbol) {
    active = symbol;
    chart = [];
    chartHoverIdx = null;
    $('name').textContent = symbol;
    $('asof').textContent = 'Loading research…';
    $('scenarios').replaceChildren();
    $('detail').textContent = '';
    $('agents').replaceChildren();
  }
  showView($('tab-research'));
  render();
}

setupTabs($('desk-tabs'), showView);
setupTabs($('stock-tabs'), tab => openStock(tab.dataset.ticker));

function persist(key, data) {
  try { localStorage.setItem(key, JSON.stringify(data)); return true; }
  catch { return false; }
}

function cell(row, content) {
  const node = row.insertCell();
  if (typeof content === 'string') node.textContent = content;
  else node.append(content);
}

function plot(points) {
  const canvas = $('chart');
  const ratio = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  canvas.width = w * ratio;
  canvas.height = h * ratio;
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);
  ctx.clearRect(0, 0, w, h);

  if (points.length < 2) {
    chartGeom = null;
    ctx.fillStyle = '#a2b1c8';
    ctx.font = '14px system-ui';
    ctx.fillText('Import daily history to display the price chart.', 4, 35);
    return;
  }

  const padL = 56;
  const padR = 10;
  const padT = 16;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  chartGeom = { padL, padT, plotW, plotH, count: points.length };

  const series = [
    { values: points.map(p => p.close), color: '#9ef0d4', dash: [] },
    { values: points.map(p => p.fast), color: '#ffd18a', dash: [6, 3] },
    { values: points.map(p => p.slow), color: '#c7b5ff', dash: [2, 3] },
  ];
  const values = series.flatMap(line => line.values).filter(value => value !== null);
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const xOf = i => padL + (i * plotW) / (points.length - 1);
  const yOf = price => padT + ((hi - price) / (hi - lo || 1)) * plotH;

  ctx.strokeStyle = '#253247';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#8fa1bc';
  ctx.font = '11px system-ui';
  ctx.textAlign = 'right';
  for (const level of [0, 0.25, 0.5, 0.75, 1]) {
    const line = padT + level * plotH;
    const price = hi - level * (hi - lo);
    ctx.beginPath();
    ctx.moveTo(padL, line);
    ctx.lineTo(padL + plotW, line);
    ctx.stroke();
    ctx.fillText(usd.format(price), padL - 7, line + 4);
  }

  ctx.lineWidth = 2;
  for (const { values: lineVals, color, dash } of series) {
    ctx.strokeStyle = color;
    ctx.setLineDash(dash);
    ctx.beginPath();
    lineVals.forEach((value, i) => {
      if (value === null) return;
      const x = xOf(i);
      if (i === 0 || lineVals[i - 1] === null) ctx.moveTo(x, yOf(value));
      else ctx.lineTo(x, yOf(value));
    });
    ctx.stroke();
  }
  ctx.setLineDash([]);

  ctx.fillStyle = '#8fa1bc';
  ctx.font = '11px system-ui';
  const midIdx = Math.floor((points.length - 1) / 2);
  ctx.textAlign = 'left';
  ctx.fillText(points[0].date, padL, h - 6);
  ctx.textAlign = 'center';
  ctx.fillText(points[midIdx].date, xOf(midIdx), h - 6);
  ctx.textAlign = 'right';
  ctx.fillText(points.at(-1).date, padL + plotW, h - 6);

  if (chartHoverIdx !== null && chartHoverIdx >= 0 && chartHoverIdx < points.length) {
    const hx = xOf(chartHoverIdx);
    const pt = points[chartHoverIdx];
    ctx.strokeStyle = 'rgba(232, 238, 248, 0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hx, padT);
    ctx.lineTo(hx, padT + plotH);
    ctx.stroke();
    for (const [val, color] of [[pt.close, '#9ef0d4'], [pt.fast, '#ffd18a'], [pt.slow, '#c7b5ff']]) {
      if (val === null) continue;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(hx, yOf(val), 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function updatePriceTooltip(idx, rect) {
  const tip = $('chart-tooltip');
  const pt = chart[idx];
  if (!pt || !chartGeom) return;
  const spread = pt.fast !== null && pt.slow !== null
    ? `${pt.fast > pt.slow ? 'Uptrend' : 'Downtrend'} (${((pt.fast / pt.slow - 1) * 100).toFixed(1)}%)`
    : 'Insufficient MA history';
  tip.innerHTML = `
    <div class="tt-date">${pt.date}</div>
    <div class="tt-row"><span class="dot" style="background:#9ef0d4"></span><span>Close</span><strong>${usd.format(pt.close)}</strong></div>
    <div class="tt-row"><span class="dot" style="background:#ffd18a"></span><span>50d MA</span><strong>${pt.fast == null ? '—' : usd.format(pt.fast)}</strong></div>
    <div class="tt-row"><span class="dot" style="background:#c7b5ff"></span><span>200d MA</span><strong>${pt.slow == null ? '—' : usd.format(pt.slow)}</strong></div>
    <div class="tt-row"><span>Regime</span><strong>${spread}</strong></div>
  `;
  tip.hidden = false;
  const { padL, plotW, count } = chartGeom;
  const x = padL + (idx / (count - 1)) * plotW;
  const tipW = tip.offsetWidth || 200;
  const left = x + tipW + 18 > rect.width ? Math.max(8, x - tipW - 14) : x + 14;
  tip.style.left = `${left}px`;
  tip.style.top = '12px';
}

const priceCanvas = $('chart');
const onPriceHover = clientX => {
  if (!chartGeom || chart.length < 2) return;
  const rect = priceCanvas.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (clientX - rect.left - chartGeom.padL) / chartGeom.plotW));
  const idx = Math.round(frac * (chartGeom.count - 1));
  if (idx !== chartHoverIdx) {
    chartHoverIdx = idx;
    plot(chart);
    updatePriceTooltip(idx, rect);
  }
};
priceCanvas.onmousemove = e => onPriceHover(e.clientX);
priceCanvas.ontouchmove = e => { if (e.touches[0]) onPriceHover(e.touches[0].clientX); };
priceCanvas.onmouseleave = () => {
  chartHoverIdx = null;
  $('chart-tooltip').hidden = true;
  plot(chart);
};

$('chart-range').querySelectorAll('button').forEach(btn => {
  btn.onclick = () => {
    chartSessions = Number(btn.dataset.sessions);
    $('chart-range').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
    render();
  };
});

function panels(container, entries) {
  container.replaceChildren(...entries.map(([title, value]) => {
    const div = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = value;
    div.append(title, strong);
    return div;
  }));
}

async function post(path, data, signal) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal,
  });
  if (!response.headers.get('content-type')?.startsWith('application/json')) {
    throw Error('Start the local desk server to run research.');
  }
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}

function readOptimizerOverrides(gainTaxDisabled) {
  const riskAversion = $('opt-risk-aversion').valueAsNumber;
  const minCash = $('opt-min-cash').valueAsNumber / 100;
  const maxTurnover = $('opt-max-turnover').valueAsNumber / 100;
  const minTrade = $('opt-min-trade').valueAsNumber;
  const tradingCost = $('opt-trading-cost').valueAsNumber / 10000;
  const gainTaxRate = $('gain-tax-rate');
  const out = {
    gain_tax_rate: !gainTaxDisabled && gainTaxRate.value ? gainTaxRate.valueAsNumber / 100 : 0,
  };
  if (Number.isFinite(riskAversion) && riskAversion > 0) out.risk_aversion = riskAversion;
  if (Number.isFinite(minCash) && minCash >= 0 && minCash <= 1) out.minimum_cash = minCash;
  if (Number.isFinite(maxTurnover) && maxTurnover > 0 && maxTurnover <= 1) out.maximum_turnover = maxTurnover;
  if (Number.isFinite(minTrade) && minTrade >= 0) out.minimum_trade = minTrade;
  if (Number.isFinite(tradingCost) && tradingCost >= 0) out.trading_cost = tradingCost;
  return out;
}

function syncOptimizerInputs(opt) {
  if (!opt) return;
  if (Number.isFinite(opt.risk_aversion)) $('opt-risk-aversion').value = String(opt.risk_aversion);
  if (Number.isFinite(opt.minimum_cash)) $('opt-min-cash').value = String(+(opt.minimum_cash * 100).toFixed(2));
  if (Number.isFinite(opt.maximum_turnover)) $('opt-max-turnover').value = String(+(opt.maximum_turnover * 100).toFixed(2));
  if (Number.isFinite(opt.minimum_trade)) $('opt-min-trade').value = String(opt.minimum_trade);
  if (Number.isFinite(opt.trading_cost)) $('opt-trading-cost').value = String(+(opt.trading_cost * 10000).toFixed(2));
}

function formatOptimizerSummary(opt) {
  if (!opt) return '';
  const parts = [
    'Risk aversion ' + opt.risk_aversion,
    'Min cash ' + pct(opt.minimum_cash),
    'Max turnover ' + pct(opt.maximum_turnover),
    'Min trade ' + usd.format(opt.minimum_trade),
    'Cost ' + (opt.trading_cost * 10000).toFixed(0) + ' bps',
  ];
  if (opt.maximum_position != null) parts.push('Max position ' + pct(opt.maximum_position));
  return 'Active optimizer settings: ' + parts.join(' · ') + '.';
}

function staticEvaluationDate() {
  if (demo) return todayIso();
  // Use the latest common date in loaded histories when evaluating historical fixtures so signals stay active.
  let latest = null;
  for (const sym of Object.keys(book)) {
    const rows = histories[sym];
    if (rows?.length) {
      const lastDate = rows.at(-1).date;
      if (!latest || lastDate > latest) latest = lastDate;
    }
  }
  return latest || bundledMarketData?.as_of || todayIso();
}

function renderAllocationBar(positions, comparable) {
  const bar = $('allocation-bar');
  const legend = $('allocation-legend');
  const held = positions.filter(p => p.shares > 0 && p.weight !== null && p.weight > 0);
  if (!comparable || !held.length) {
    bar.hidden = true;
    legend.hidden = true;
    return;
  }
  bar.replaceChildren(...held.map((p, idx) => {
    const seg = document.createElement('span');
    seg.style.width = `${(p.weight * 100).toFixed(2)}%`;
    seg.style.background = ALLOC_COLORS[idx % ALLOC_COLORS.length];
    seg.title = `${p.ticker}: ${pct(p.weight)}`;
    return seg;
  }));
  legend.replaceChildren(...held.map((p, idx) => {
    const item = document.createElement('span');
    item.className = 'alloc-legend-item';
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = ALLOC_COLORS[idx % ALLOC_COLORS.length];
    item.append(dot, document.createTextNode(`${p.ticker} ${pct(p.weight)}`));
    return item;
  }));
  bar.hidden = false;
  legend.hidden = false;
}

async function render(message, submitted = false) {
  clearTimeout(proposalTimer);
  syncStockTabs();
  researchRequest?.abort();
  const request = new AbortController();
  researchRequest = request;

  const method = $('allocation-method').value;
  const hasRawBasis = !staticMode && latestPositions.some(p => p.cost_basis !== null);
  const gainTaxRate = $('gain-tax-rate');
  gainTaxRate.disabled = method !== 'optimize' || demo || (staticMode && !hasRawBasis);
  $('gain-tax-setting').hidden = gainTaxRate.disabled;
  $('gain-tax-note').hidden = gainTaxRate.disabled;
  $('opt-params-panel').hidden = method !== 'optimize';

  const valid = $('proposal-form').checkValidity();
  const optPayload = method === 'optimize' ? readOptimizerOverrides(gainTaxRate.disabled) : null;
  const effectiveOpt = optPayload ? { ...optimizerDefaults, ...optPayload } : optimizerDefaults;
  const optimizerSummary = $('optimizer-summary');
  optimizerSummary.hidden = method !== 'optimize' || !effectiveOpt;
  if (!optimizerSummary.hidden) optimizerSummary.textContent = formatOptimizerSummary(effectiveOpt);

  if (staticMode) {
    try {
      const payload = {
        positions: book,
        histories,
        active,
        demo,
        horizon: Number($('horizon').value),
        cash: valid ? $('cash').valueAsNumber : 0,
        use_signals: method === 'reinvest',
        optimization: optPayload,
        chart_sessions: chartSessions,
      };
      const data = runLocalResearch(payload, staticEvaluationDate(), {
        positions: defaultPositions,
        horizon: Number($('horizon').value),
        optimization: optimizerDefaults,
      });
      display(data, message, submitted, valid);
    } catch (error) {
      $('status').textContent = error.message;
      $('proposal-table').hidden = true;
      $('proposal-note').textContent = 'Research could not be updated.';
    }
    return;
  }

  const activeSnapshots = Object.create(null);
  if (!demo) {
    for (const symbol of Object.keys(book)) {
      if (!Object.hasOwn(histories, symbol) && Object.hasOwn(snapshotIds, symbol)) {
        activeSnapshots[symbol] = snapshotIds[symbol];
      }
    }
  }
  try {
    const data = await post('/api/v1/research', {
      positions: book,
      histories,
      snapshot_ids: activeSnapshots,
      active,
      demo,
      horizon: Number($('horizon').value),
      cash: valid ? $('cash').valueAsNumber : 0,
      use_signals: method === 'reinvest',
      optimization: optPayload,
      chart_sessions: chartSessions,
    }, request.signal);
    if (!request.signal.aborted) display(data, message, submitted, valid);
  } catch (error) {
    if (!request.signal.aborted) {
      $('status').textContent = error.message;
      $('proposal-table').hidden = true;
      $('proposal-note').textContent = 'Research could not be updated.';
    }
  }
}

function display(data, message, submitted, valid) {
  const { positions, total, date, comparable } = data;
  latestPositions = positions;
  const warnings = (data.risk_warnings || []).filter(warning => warning.symbols.includes(active));
  $('risk-warning').textContent = warnings.map(warning =>
    warning.symbols.join(' / ') + ' has ' + warning.observations + ' matching return periods. ' +
    'The risk model needs ' + warning.minimum + ' to estimate correlation.').join(' ');

  const modeNote = staticMode && !demo ? ' · Client-side engine' : '';
  $('status').textContent = message || (demo ? 'Sample mode · Synthetic prices and simulated signals.' :
    !positions.some(p => p.shares > 0) ? 'No stock holdings · Cash can be allocated in the proposal.' :
    comparable ? 'Tracked portfolio · ' + usd.format(total) + ' · ' + date + modeNote :
    'Import prices with a common closing date for every held ticker to compare position weights.');

  renderAllocationBar(positions, comparable);

  const body = $('rows');
  body.replaceChildren();
  for (const p of positions) {
    const row = body.insertRow();
    const symbol = document.createElement('button');
    symbol.type = 'button';
    symbol.className = 'symbol';
    symbol.textContent = p.ticker;
    symbol.onclick = () => {
      openStock(p.ticker);
      $('stock-tabs').querySelector('[aria-selected="true"]')?.focus();
    };
    cell(row, symbol);
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.step = 'any';
    input.value = p.shares;
    input.setAttribute('aria-label', p.ticker + ' shares');
    input.onchange = () => {
      if (!input.checkValidity() || !Number.isFinite(input.valueAsNumber)) { input.value = p.shares; return; }
      book[p.ticker] = input.valueAsNumber;
      render(persist('equity-positions', book) ? undefined : 'Shares updated for this session. Browser storage is full or unavailable.');
    };
    cell(row, input);
    cell(row, p.price === null ? '—' : usd.format(p.price) + (p.snapshot ? ' snapshot' : ''));
    cell(row, p.cost_basis ? usd.format(p.cost_basis.per_share) + ' · ' + p.cost_basis.purchase_date : '—');
    cell(row, p.weight === null ? '—' : pct(p.weight));
    const badge = document.createElement('span');
    badge.className = 'badge ' + p.model.signal.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    badge.textContent = p.model.signal;
    cell(row, badge);
  }

  const selected = positions.find(p => p.ticker === active);
  const model = selected?.model || { signal: 'Insufficient data', fast: null };
  chart = data.chart;
  chartHoverIdx = null;
  $('chart-tooltip').hidden = true;
  $('name').textContent = active + ' · ' + model.signal;
  const span = data.history_start && chart.length ? data.history_start + ' → ' + chart.at(-1).date : (chart.length ? 'Through ' + chart.at(-1).date : '');
  $('asof').textContent = chart.length
    ? span + ' · Latest ' + usd.format(chart.at(-1).close) + ' · ' + data.history_count.toLocaleString('en-US') + ' closes (showing ' + chart.length.toLocaleString('en-US') + ')'
    : 'No daily closes loaded. Connect an Alpaca data backend, try sample data, or import a CSV.';
  $('chart-range').hidden = chart.length < 2;
  plot(chart);

  panels($('scenarios'), [['Bear (20th pct)', model.low], ['Median (50th pct)', model.median], ['Bull (80th pct)', model.high]]
    .map(([label, value]) => [label, value == null ? '—' : pct(value)]));

  $('detail').textContent = model.fast === null
    ? 'Import at least 200 trading sessions to measure the trend. Forward scenarios require a longer history.'
    : (model.up ? 'Uptrend' : 'Downtrend') + ' · ' + model.count + ' matching non-overlapping windows. ' +
      (model.stale ? 'Refresh the history for a live signal.' : 'Scenario returns are historical analogs.');

  showProposal(data, submitted, valid);

  const risk = selected?.weight == null ? 'Weight unavailable' : pct(selected.weight) + ' of tracked value';
  panels($('agents'), [
    ['Data validation', data.history_count + ' daily closes'],
    ['Trend model', model.fast === null ? 'Waiting for daily prices' :
      usd.format(model.fast) + ' / ' + usd.format(model.slow) + ' (50 / 200 day averages)'],
    ['Portfolio risk', risk],
  ]);
}

function showProposal(data, submitted, valid) {
  const body = $('proposal-rows');
  const note = $('proposal-note');
  body.replaceChildren();
  $('proposal-table').hidden = true;
  if (!valid) {
    note.textContent = 'Enter a cash balance of zero or more and, if provided, a gain tax rate from 0% to 100%.';
    return;
  }
  if (!data.proposal) {
    note.textContent = data.proposal_error;
    return;
  }
  const result = data.proposal;
  const proposalDate = result.date || data.date;
  const priceDescription = {
    snapshot: 'Snapshot closes',
    synthetic: 'Synthetic closes',
    history: 'Historical closes',
    raw: 'Unadjusted Alpaca closes',
  };
  const priceSource = demo ? 'synthetic' : result.price_source || data.price_source;
  const summary = proposalDate
    ? priceDescription[priceSource] + ' as of ' + proposalDate + '. Largest stock after rebalancing ' +
      pct(result.largest_weight) + '. Dollar estimates exclude taxes and fees.'
    : 'Cash-only portfolio.';
  let cashSummary = '';
  if (result.optimized) {
    cashSummary = ' Estimated turnover ' + pct(result.turnover) + ' · Cash ' + pct(result.cash_weight) + '.';
    if (result.estimated_tax_drag > 0) {
      cashSummary += ' Estimated tax drag on proposed sales ' + usd.format(result.estimated_tax_drag) + '.';
    }
  } else if (result.use_signals) {
    if (result.available < 0.005) {
      cashSummary = ' No cash is available to reinvest. Enter cash to allocate.';
    } else if (result.reinvested < 0.005) {
      cashSummary = ' ' + usd.format(result.reserve) + ' stays in cash. There is no eligible Buy signal.';
    } else {
      cashSummary = ' Reinvested ' + usd.format(result.reinvested) + ' in the Buy rows below. ' +
        usd.format(result.reserve) + ' remains in cash.';
    }
  }
  note.textContent = (submitted ? 'Proposal updated. ' : '') + summary + cashSummary;
  for (const p of result.rows) {
    const row = body.insertRow();
    const change = Math.abs(p.delta) < 0.005 ? 'Hold' :
      (p.ticker === 'Cash' ? (p.delta > 0 ? 'Increase ' : 'Decrease ') : (p.delta > 0 ? 'Buy ' : 'Trim ')) + usd.format(Math.abs(p.delta));
    for (const value of [
      p.ticker,
      pct(p.current_weight),
      pct(p.target_weight),
      usd.format(p.target),
      p.target_shares === null ? '—' : shareCount.format(p.target_shares),
      change,
      p.reason,
    ]) cell(row, value);
  }
  $('proposal-table').hidden = false;
}

$('proposal-form').onsubmit = event => {
  event.preventDefault();
  clearTimeout(proposalTimer);
  render(undefined, true);
};
$('proposal-form').oninput = event => {
  if (event.target.tagName === 'SELECT') return;
  clearTimeout(proposalTimer);
  proposalTimer = setTimeout(() => render(), 200);
};
$('opt-params-panel').oninput = () => {
  clearTimeout(proposalTimer);
  proposalTimer = setTimeout(() => render(), 200);
};
$('allocation-method').onchange = () => {
  clearTimeout(proposalTimer);
  render();
};
$('run').onclick = () => render();
$('horizon').onchange = () => render();

$('reset-book').onclick = () => {
  book = Object.assign(Object.create(null), defaultPositions);
  active = Object.keys(book)[0] || 'GOOG';
  persist('equity-positions', book);
  if (staticMode && bundledMarketData?.histories) {
    for (const k of Object.keys(histories)) delete histories[k];
    Object.assign(histories, bundledMarketData.histories);
    demo = false;
    demoButton.textContent = 'Try sample data';
  }
  render('Restored default portfolio holdings.');
};

function importHistory(imported, source) {
  historyRevision++;
  $('alpaca').disabled = false;
  for (const ticker of Object.keys(imported)) {
    delete snapshotIds[ticker];
    book[ticker] ??= 0;
  }
  Object.assign(histories, imported);
  active = Object.hasOwn(imported, active) ? active : Object.keys(imported)[0];
  demo = false;
  demoButton.textContent = 'Try sample data';
  Object.assign(csvHistories, imported);
  const savedHistory = persist('equity-histories', csvHistories);
  const savedBook = persist('equity-positions', book);
  render(savedHistory && savedBook ? undefined :
    source + ' loaded for this session. Browser storage is full or unavailable.');
}

function updateModePill() {
  const pill = $('mode-pill');
  if (!staticMode) {
    pill.textContent = 'Live Python Desk';
    pill.className = 'mode-pill is-live';
  } else if (dataBackend.url) {
    pill.textContent = 'Live Alpaca Proxy' + (dataBackend.backfill ? ' · 2000+' : ' · 2016+');
    pill.className = 'mode-pill is-live';
  } else {
    pill.textContent = 'Interactive Static Site · Browser Engine';
    pill.className = 'mode-pill is-static';
  }
  $('alpaca').textContent = !staticMode || dataBackend.url ? 'Load Alpaca prices' : 'Load bundled history';
}

function syncBackendForm() {
  $('backend-url').value = dataBackend.url;
  $('backend-token').value = dataBackend.token;
  $('backend-feed').value = dataBackend.feed;
  $('backend-backfill').checked = Boolean(dataBackend.backfill);
  updateModePill();
}

function backendHeaders() {
  const headers = {};
  if (dataBackend.token) headers['X-API-Token'] = dataBackend.token;
  return headers;
}

async function testBackendHealth(baseUrl) {
  const clean = baseUrl.replace(/\/+$/, '');
  const response = await fetch(clean + '/api/v1/health', { headers: backendHeaders() });
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
    throw Error('Endpoint did not return a valid /api/v1/health JSON response.');
  }
  return response.json();
}

$('toggle-backend').onclick = () => {
  const panel = $('backend-panel');
  const nextHidden = !panel.hidden;
  panel.hidden = nextHidden;
  $('toggle-backend').setAttribute('aria-expanded', String(!nextHidden));
};

$('backend-form').onsubmit = async event => {
  event.preventDefault();
  const status = $('backend-status');
  const rawUrl = $('backend-url').value.trim().replace(/\/+$/, '');
  dataBackend = {
    url: rawUrl,
    token: $('backend-token').value.trim(),
    feed: $('backend-feed').value === 'iex' ? 'iex' : 'sip',
    backfill: $('backend-backfill').checked,
  };
  persist('mltrading-data-backend', dataBackend);
  updateModePill();
  if (!rawUrl) {
    status.textContent = 'Data backend URL cleared. Using bundled static data.';
    return;
  }
  status.textContent = 'Testing connection…';
  try {
    const info = await testBackendHealth(rawUrl);
    if (!info.alpaca_configured) {
      status.textContent = 'Connected, but Alpaca credentials are not configured on the backend yet.';
    } else {
      status.textContent = `Connected (${info.feed || dataBackend.feed} feed${dataBackend.backfill ? ' + pre-2016 backfill' : ''}). Refreshing tracked symbols…`;
      await loadAlpaca(true);
    }
  } catch (err) {
    status.textContent = 'Could not connect: ' + (err?.message || 'check URL and CORS settings.');
  }
};

$('backend-clear').onclick = () => {
  dataBackend = { url: '', token: '', feed: 'sip', backfill: true };
  persist('mltrading-data-backend', dataBackend);
  syncBackendForm();
  $('backend-status').textContent = 'Disconnected from external data proxy.';
};

async function loadAlpaca(showErrors = false, targetSymbols = null) {
  const remoteUrl = staticMode ? dataBackend.url : '';
  if (staticMode && !remoteUrl) {
    if (bundledMarketData?.histories) {
      demo = false;
      demoButton.textContent = 'Try sample data';
      Object.assign(histories, bundledMarketData.histories);
      for (const sym of Object.keys(bundledMarketData.histories)) book[sym] ??= defaultPositions[sym] ?? 0;
      $('alpaca-status').textContent = `Loaded bundled history through ${bundledMarketData.as_of}. Connect a Data backend to fetch any ticker live.`;
      render();
    } else if (showErrors) {
      $('alpaca-status').textContent = 'Live market-data sync is available in the local desk or via a connected Data backend.';
    }
    return;
  }

  const button = $('alpaca');
  const status = $('alpaca-status');
  status.textContent = '';
  button.disabled = true;
  const revision = ++historyRevision;
  try {
    const symbols = targetSymbols && targetSymbols.length ? targetSymbols : Object.keys(book);
    if (!symbols.length) return;
    const params = new URLSearchParams({
      symbols: symbols.join(','),
      backfill: dataBackend.backfill ? '1' : '0',
    });
    if (remoteUrl) params.set('feed', dataBackend.feed);
    const endpoint = (remoteUrl ? remoteUrl : '') + '/api/v1/alpaca/history?' + params.toString();
    const response = await fetch(endpoint, { headers: remoteUrl ? backendHeaders() : {} });
    if (revision !== historyRevision) return;
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
      if (showErrors || response.status === 502 || response.status === 503 || response.status === 401) {
        status.textContent = response.status === 401
          ? 'Data backend rejected the access token (HTTP 401).'
          : response.status === 502
            ? 'Alpaca history could not be fetched. Check credentials and market-data access, then retry.'
            : 'Alpaca history is unavailable. Check backend credentials or Data backend settings.';
      }
      return;
    }
    const data = await response.json();
    if (revision === historyRevision) {
      for (const [symbol, rows] of Object.entries(data.histories || {})) {
        const snapshotId = !staticMode ? rows?.at?.(-1)?.snapshot_id : null;
        if (typeof snapshotId === 'string' && /^[0-9a-f]{64}$/.test(snapshotId)) {
          snapshotIds[symbol] = snapshotId;
          delete histories[symbol];
        } else {
          delete snapshotIds[symbol];
          histories[symbol] = rows;
        }
      }
      const failures = Object.entries(data.errors || {});
      const loadedCount = Object.keys(data.histories || {}).length;
      if (failures.length) {
        status.textContent = failures.map(([symbol, error]) => symbol + ': ' + error).join(' · ');
      } else if (showErrors && loadedCount) {
        status.textContent = `Loaded ${loadedCount} ticker${loadedCount === 1 ? '' : 's'} from Alpaca${dataBackend.backfill ? ' (with pre-2016 backfill)' : ''}.`;
      }
      render();
    }
  } catch {
    if (showErrors && revision === historyRevision) {
      status.textContent = remoteUrl
        ? 'Could not reach the configured Data backend proxy.'
        : 'Could not reach the local desk for Alpaca history.';
    }
  } finally {
    if (revision === historyRevision) button.disabled = false;
  }
}
$('alpaca').onclick = () => loadAlpaca(true);

$('csv').onchange = async event => {
  const file = event.target.files[0];
  if (!file) return;
  const ticker = active;
  try {
    const text = await file.text();
    if (staticMode) {
      const imported = importCsv(text, ticker, todayIso());
      importHistory(imported, 'CSV history');
    } else {
      const result = await post('/api/v1/history/csv', { csv: text, ticker });
      importHistory(result.histories, 'CSV history');
    }
  } catch (error) {
    render(error.message);
  }
  event.target.value = '';
};

function addAndLookupTicker(rawInput) {
  const ticker = rawInput.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9.\-]{0,11}$/.test(ticker)) {
    render('Enter a valid ticker.');
    return false;
  }
  book[ticker] ??= 0;
  active = ticker;
  demo = false;
  demoButton.textContent = 'Try sample data';
  showView($('tab-research'));
  const saved = persist('equity-positions', book);
  if (!staticMode || dataBackend.url) {
    render(saved ? `Fetching ${ticker} from Alpaca…` : 'Ticker added for this session. Fetching from Alpaca…');
    if (location.protocol !== 'file:') loadAlpaca(true, [ticker]);
  } else if (histories[ticker]?.length) {
    render(saved ? undefined : 'Ticker added for this session.');
  } else {
    render(`${ticker} added. Connect a Cloudflare Worker in Data backend (or import a CSV) to load live history for ${ticker}.`);
  }
  return true;
}

$('quick-lookup').onsubmit = event => {
  event.preventDefault();
  if (addAndLookupTicker($('quick-ticker').value)) $('quick-ticker').value = '';
};

$('add').onsubmit = event => {
  event.preventDefault();
  if (addAndLookupTicker($('new').value)) $('new').value = '';
};

window.addEventListener('resize', () => plot(chart));

async function loadWalkForwardBundle() {
  try {
    const response = await fetch('data/walk-forward.json');
    if (response.ok && response.headers.get('content-type')?.includes('json')) {
      const bundle = await response.json();
      backtestExplorer.setData(bundle);
      return;
    }
  } catch {
    // Fall through to message below.
  }
  backtestExplorer.renderEmpty('Precomputed walk-forward data is unavailable.');
}

async function initializeStaticMode() {
  staticMode = true;
  try {
    const response = await fetch('data/market-data.json');
    if (response.ok && response.headers.get('content-type')?.includes('json')) {
      bundledMarketData = await response.json();
      if (bundledMarketData.positions) defaultPositions = { ...bundledMarketData.positions };
      if (bundledMarketData.optimization) optimizerDefaults = { ...bundledMarketData.optimization };
      if (bundledMarketData.horizon) $('horizon').value = String(bundledMarketData.horizon);
      if (bundledMarketData.api_url && !dataBackend.url) {
        dataBackend.url = String(bundledMarketData.api_url).replace(/\/+$/, '');
      }
      if (bundledMarketData.histories) {
        for (const [sym, rows] of Object.entries(bundledMarketData.histories)) {
          if (!Object.hasOwn(histories, sym)) histories[sym] = rows;
        }
      }
    }
  } catch {
    // Fallback to built-in DEFAULT_SETTINGS + sample mode if market-data.json isn't present.
  }

  syncBackendForm();
  syncOptimizerInputs(optimizerDefaults);
  if (savedBook === null && !Object.keys(book).length) {
    Object.assign(book, defaultPositions);
    active = Object.keys(book)[0] || active;
  }
  if (!Object.keys(histories).length) {
    demo = true;
    demoButton.textContent = 'Return to my data';
  }
}

function applyInitialTab() {
  const paramTab = new URLSearchParams(location.search).get('tab') || location.hash.replace(/^#/, '');
  const map = {
    portfolio: 'tab-portfolio',
    research: 'tab-research',
    proposal: 'tab-proposal',
    backtest: 'tab-backtest',
    'walk-forward': 'tab-backtest',
  };
  const targetId = map[paramTab?.toLowerCase()];
  if (targetId && $(targetId)) showView($(targetId));
}

async function initialize() {
  let liveOk = false;
  try {
    const response = await fetch('/api/v1/config');
    if (response.ok && response.headers.get('content-type')?.startsWith('application/json')) {
      const settings = await response.json();
      liveOk = true;
      if (settings.positions) defaultPositions = { ...settings.positions };
      if (settings.optimization) optimizerDefaults = { ...settings.optimization };
      syncBackendForm();
      syncOptimizerInputs(optimizerDefaults);
      if (savedBook === null && !Object.keys(book).length) {
        Object.assign(book, settings.positions);
        active = Object.keys(book)[0] || active;
      }
      $('horizon').value = String(settings.horizon);
    }
  } catch {
    // No local Python server; switch to static browser mode.
  }

  if (!liveOk) {
    await initializeStaticMode();
  }

  applyInitialTab();
  loadWalkForwardBundle();
  render();
  if (liveOk && !demo && location.protocol !== 'file:') loadAlpaca();
}

initialize();
