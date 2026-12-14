/**
 * Client-side MLTrading research, CSV import, covariance, and portfolio optimization engine.
 * Mirrors mltrading.api.research, mltrading.alpha.trend_analog, mltrading.portfolio.risk,
 * and mltrading.portfolio.optimizer so the desk works identically on static GitHub Pages.
 */

export const SNAPSHOT_DATE = '2026-12-02';
export const SNAPSHOT = Object.freeze({
  GOOG: 288.55,
  AMZN: 262.57,
  AAPL: 351.08,
  TSLA: 424.63,
});

export const DEFAULT_SETTINGS = Object.freeze({
  positions: Object.freeze({ GOOG: 900, AMZN: 100, AAPL: 100, TSLA: 100 }),
  horizon: 126,
  optimization: Object.freeze({
    risk_aversion: 4.0,
    trading_cost: 0.001,
    minimum_cash: 0.02,
    maximum_turnover: 0.25,
    minimum_trade: 500.0,
    maximum_position: null,
  }),
});

const HORIZONS = new Set([63, 126, 252]);
const FAST_WINDOW = 50;
const SLOW_WINDOW = 200;
const MIN_RETURNS = 60;
const DIAGONAL_SHRINKAGE = 0.15;
const MAX_SHRINKAGE = 0.85;
const TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,11}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function validateTicker(value) {
  if (typeof value !== 'string' || !TICKER_RE.test(value)) {
    throw new Error('Enter a valid ticker.');
  }
  return value;
}

function validateNumber(value, minimum = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) {
    throw new Error('Expected a finite number in range.');
  }
  return value;
}

function parseIsoDayNumber(iso) {
  if (typeof iso !== 'string' || !ISO_DATE_RE.test(iso)) {
    throw new Error('Expected a YYYY-MM-DD closing date.');
  }
  const [y, m, d] = iso.split('-').map(Number);
  const utc = Date.UTC(y, m - 1, d);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d
  ) {
    throw new Error(`Invalid calendar date: ${iso}.`);
  }
  return Math.floor(utc / 86400000);
}

function formatDayNumber(dayNum) {
  const dt = new Date(dayNum * 86400000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function todayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function daysBetween(earlierIso, laterIso) {
  return parseIsoDayNumber(laterIso) - parseIsoDayNumber(earlierIso);
}

export function normalizeHistory(rows, today) {
  if (!Array.isArray(rows)) {
    throw new Error('Expected a list of closing prices.');
  }
  const todayNum = parseIsoDayNumber(today);
  const indexed = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') {
      throw new Error('Expected a date and closing price.');
    }
    const rawDay = row.date;
    const dayNum = parseIsoDayNumber(rawDay);
    const price = validateNumber(row.close, 0);
    if (dayNum > todayNum || price <= 0) {
      throw new Error('Each close needs a valid past or current date and a positive price.');
    }
    const rawClose = row.raw_close == null ? null : validateNumber(row.raw_close, 0);
    if (rawClose !== null && rawClose <= 0) {
      throw new Error('Raw close must be positive.');
    }
    const splitFactor = row.split_factor == null ? null : validateNumber(row.split_factor, 0);
    if (splitFactor !== null && splitFactor <= 0) {
      throw new Error('Split factor must be positive.');
    }
    if (indexed.has(rawDay)) {
      throw new Error(`Duplicate close on ${rawDay}.`);
    }
    indexed.set(rawDay, {
      date: rawDay,
      dayNum,
      close: price,
      raw_close: rawClose,
      snapshot_id: row.snapshot_id ?? null,
      split_factor: splitFactor,
    });
  }
  return [...indexed.values()].sort((a, b) => a.dayNum - b.dayNum);
}

function wireHistory(bars) {
  return bars.map(bar => {
    const out = { date: bar.date, close: bar.close };
    if (bar.raw_close !== null) {
      out.raw_close = bar.raw_close;
      out.snapshot_id = bar.snapshot_id;
      out.split_factor = bar.split_factor;
    }
    return out;
  });
}

function parseCsvRows(text) {
  const clean = text.startsWith('\ufeff') ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(field);
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new Error('Unterminated quoted value in CSV.');
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

export function importCsv(content, fallbackTicker, today = todayIso()) {
  if (typeof content !== 'string' || typeof fallbackTicker !== 'string') {
    throw new Error('Expected CSV text and a fallback ticker.');
  }
  const rows = parseCsvRows(content);
  if (!rows.length) throw new Error('The CSV contains no header row.');
  const headerMap = new Map();
  rows[0].forEach((name, idx) => {
    headerMap.set(name.toLowerCase().replace(/[\s_]/g, ''), idx);
  });
  const dateIdx = headerMap.get('date');
  const closeIdx = headerMap.has('adjclose') ? headerMap.get('adjclose') : headerMap.get('close');
  const tickerIdx = headerMap.get('ticker');
  if (dateIdx === undefined || closeIdx === undefined) {
    throw new Error('Include Date and Adj Close or Close columns.');
  }
  const groups = Object.create(null);
  for (let line = 1; line < rows.length; line++) {
    const cols = rows[line];
    const rawSymbol = tickerIdx !== undefined && cols[tickerIdx] ? cols[tickerIdx] : fallbackTicker;
    const symbol = validateTicker(rawSymbol.trim().toUpperCase());
    const day = (cols[dateIdx] || '').trim();
    const closeStr = (cols[closeIdx] || '').trim();
    if (!day || !closeStr) {
      throw new Error(`Missing date or close on CSV line ${line + 1}.`);
    }
    const close = Number(closeStr);
    if (!Number.isFinite(close)) {
      throw new Error(`Invalid numeric close on CSV line ${line + 1}.`);
    }
    if (!groups[symbol]) groups[symbol] = [];
    groups[symbol].push({ date: day, close });
  }
  const symbols = Object.keys(groups);
  if (!symbols.length) throw new Error('The CSV contains no price rows.');
  const result = Object.create(null);
  for (const symbol of symbols) {
    result[symbol] = wireHistory(normalizeHistory(groups[symbol], today));
  }
  return result;
}

export function sampleHistory(symbol, today = todayIso()) {
  let seed = 0;
  for (const ch of symbol) seed += ch.codePointAt(0);
  seed = seed >>> 0;
  const todayNum = parseIsoDayNumber(today);
  let close = 70;
  const bars = [];
  for (let offset = 4600; offset >= 0; offset--) {
    const dayNum = todayNum - offset;
    // 1970-01-01 was Thursday (day 3 if Mon=0)
    const dow = ((dayNum + 3) % 7 + 7) % 7;
    if (dow < 5) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      close *= 1 + 0.0005 + (seed / 4294967296 - 0.5) * 0.032;
      bars.push({
        date: formatDayNumber(dayNum),
        dayNum,
        close,
        raw_close: null,
        snapshot_id: null,
        split_factor: null,
      });
    }
  }
  return bars;
}

export function movingAverages(closes, windowSize) {
  const prefix = new Float64Array(closes.length + 1);
  for (let i = 0; i < closes.length; i++) {
    prefix[i + 1] = prefix[i] + closes[i];
  }
  const out = new Array(closes.length);
  for (let end = 1; end <= closes.length; end++) {
    out[end - 1] = end < windowSize ? null : (prefix[end] - prefix[end - windowSize]) / windowSize;
  }
  return out;
}

export function predictHistoricalAnalog(bars, horizon, asOf) {
  if (!HORIZONS.has(horizon)) {
    throw new Error('Select a 63-, 126-, or 252-session horizon.');
  }
  const asOfNum = parseIsoDayNumber(asOf);
  const filtered = bars.filter(bar => bar.dayNum <= asOfNum);
  const closes = filtered.map(bar => bar.close);
  if (closes.length < SLOW_WINDOW) {
    return {
      signal: 'Insufficient data',
      count: 0,
      up: null,
      stale: false,
      fast: null,
      slow: null,
      low: null,
      median: null,
      high: null,
    };
  }
  const fast = movingAverages(closes, FAST_WINDOW);
  const slow = movingAverages(closes, SLOW_WINDOW);
  const last = closes.length - 1;
  const rising = index => fast[index] !== null && slow[index] !== null && fast[index] > slow[index];
  const up = rising(last);
  const latestNum = filtered[last].dayNum;
  const stale = asOfNum - latestNum > 10;

  const returns = [];
  for (let idx = last - horizon; idx > SLOW_WINDOW - 2; idx -= horizon) {
    if (rising(idx) === up) {
      returns.push(closes[idx + horizon] / closes[idx] - 1);
    }
  }
  returns.sort((a, b) => a - b);

  const base = {
    signal: 'Insufficient data',
    count: returns.length,
    up,
    stale,
    fast: fast[last],
    slow: slow[last],
    low: null,
    median: null,
    high: null,
  };
  if (returns.length < 5) return base;

  const quantile = prob => {
    const idx = (returns.length - 1) * prob;
    const lower = Math.floor(idx);
    const upper = Math.min(lower + 1, returns.length - 1);
    return returns[lower] + (returns[upper] - returns[lower]) * (idx - lower);
  };

  const median = quantile(0.5);
  let signal = 'Hold';
  if (stale) signal = 'Stale data';
  else if (up && median > 0.05) signal = 'Buy';
  else if (!up && median < -0.05) signal = 'Sell';

  return {
    ...base,
    signal,
    low: quantile(0.2),
    median,
    high: quantile(0.8),
  };
}

function windowBars(bars, asOfNum, windowSize = 252) {
  const valid = bars.filter(bar => bar.dayNum <= asOfNum);
  return valid.slice(-windowSize - 1);
}

function barIntervals(bars, asOfNum, windowSize = 252) {
  const sliced = windowBars(bars, asOfNum, windowSize);
  const set = new Set();
  for (let i = 1; i < sliced.length; i++) {
    set.add(`${sliced[i - 1].date}|${sliced[i].date}`);
  }
  return set;
}

export function overlapWarnings(barsBySymbol, heldSet, asOf, windowSize = 252) {
  const asOfNum = parseIsoDayNumber(asOf);
  const intervals = new Map();
  for (const [symbol, bars] of Object.entries(barsBySymbol)) {
    if (bars.length) intervals.set(symbol, barIntervals(bars, asOfNum, windowSize));
  }
  const symbols = [...intervals.keys()];
  const warnings = [];
  for (let i = 0; i < symbols.length; i++) {
    for (let j = 0; j < i; j++) {
      const left = symbols[i];
      const right = symbols[j];
      if (!heldSet.has(left) && !heldSet.has(right)) continue;
      const leftSet = intervals.get(left);
      const rightSet = intervals.get(right);
      let count = 0;
      for (const key of leftSet) {
        if (rightSet.has(key)) count++;
      }
      if (count < MIN_RETURNS) {
        warnings.push({
          code: 'insufficient_return_overlap',
          symbols: [left, right].sort(),
          observations: count,
          minimum: MIN_RETURNS,
        });
      }
    }
  }
  return warnings;
}

function weightedVariance1D(values) {
  const n = values.length;
  const weights = new Float64Array(n);
  let wSum = 0;
  for (let i = 0; i < n; i++) {
    const w = Math.pow(2, -(n - 1 - i) / 63);
    weights[i] = w;
    wSum += w;
  }
  let mean = 0;
  for (let i = 0; i < n; i++) {
    weights[i] /= wSum;
    mean += weights[i] * values[i];
  }
  let variance = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    variance += weights[i] * d * d;
  }
  return variance;
}

function weightedCov2D(xs, ys) {
  const n = xs.length;
  const weights = new Float64Array(n);
  let wSum = 0;
  for (let i = 0; i < n; i++) {
    const w = Math.pow(2, -(n - 1 - i) / 63);
    weights[i] = w;
    wSum += w;
  }
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    weights[i] /= wSum;
    mx += weights[i] * xs[i];
    my += weights[i] * ys[i];
  }
  let cxx = 0;
  let cyy = 0;
  let cxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    const w = weights[i];
    cxx += w * dx * dx;
    cyy += w * dy * dy;
    cxy += w * dx * dy;
  }
  return { cxx, cyy, cxy };
}

/**
 * Jacobi eigendecomposition for real symmetric matrices (n <= 50).
 * Returns { values: Float64Array, vectors: Float64Array[] (column-major: vectors[col][row]) }.
 */
function jacobiEigenSymmetric(matrix) {
  const n = matrix.length;
  const a = matrix.map(row => Float64Array.from(row));
  const v = Array.from({ length: n }, (_, i) => {
    const col = new Float64Array(n);
    col[i] = 1;
    return col;
  });

  const maxSweeps = 100 * n * n;
  for (let iter = 0; iter < maxSweeps; iter++) {
    let p = 0;
    let q = 1;
    let maxOff = 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const val = Math.abs(a[i][j]);
        if (val > maxOff) {
          maxOff = val;
          p = i;
          q = j;
        }
      }
    }
    if (maxOff < 1e-13) break;

    const app = a[p][p];
    const aqq = a[q][q];
    const apq = a[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0
      ? 1 / (tau + Math.sqrt(1 + tau * tau))
      : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    for (let k = 0; k < n; k++) {
      if (k !== p && k !== q) {
        const akp = a[k][p];
        const akq = a[k][q];
        a[k][p] = a[p][k] = c * akp - s * akq;
        a[k][q] = a[q][k] = s * akp + c * akq;
      }
    }
    a[p][p] = c * c * app - 2 * s * c * apq + s * s * aqq;
    a[q][q] = s * s * app + 2 * s * c * apq + c * c * aqq;
    a[p][q] = a[q][p] = 0;

    for (let k = 0; k < n; k++) {
      const vkp = v[k][p];
      const vkq = v[k][q];
      v[k][p] = c * vkp - s * vkq;
      v[k][q] = s * vkp + c * vkq;
    }
  }
  const values = new Float64Array(n);
  for (let i = 0; i < n; i++) values[i] = a[i][i];
  return { values, vectors: v };
}

export function estimateCovariance(histories, asOf, windowSize = 252) {
  if (!histories.length) {
    throw new Error('Risk estimation needs at least one priced asset.');
  }
  const asOfNum = parseIsoDayNumber(asOf);
  const series = [];
  for (const bars of histories) {
    const sliced = windowBars(bars, asOfNum, windowSize);
    if (sliced.length <= MIN_RETURNS || sliced[sliced.length - 1].dayNum !== asOfNum) {
      throw new Error('Optimization needs at least 61 closing prices per asset through the valuation date.');
    }
    const returns = new Map();
    for (let i = 1; i < sliced.length; i++) {
      const ret = sliced[i].close / sliced[i - 1].close - 1;
      if (!Number.isFinite(ret)) {
        throw new Error('Non-finite returns cannot be used for risk estimation.');
      }
      returns.set(`${sliced[i - 1].date}|${sliced[i].date}`, ret);
    }
    series.push(returns);
  }

  const n = series.length;
  const vol = series.map(map => Math.sqrt(weightedVariance1D([...map.values()])));
  const corr = Array.from({ length: n }, (_, i) => {
    const row = new Float64Array(n);
    row[i] = 1;
    return row;
  });

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      const left = series[i];
      const right = series[j];
      const overlapKeys = [];
      for (const key of left.keys()) {
        if (right.has(key)) overlapKeys.push(key);
      }
      overlapKeys.sort();
      if (overlapKeys.length < MIN_RETURNS) continue;
      const xs = overlapKeys.map(k => left.get(k));
      const ys = overlapKeys.map(k => right.get(k));
      const { cxx, cyy, cxy } = weightedCov2D(xs, ys);
      const denom = Math.sqrt(cxx * cyy);
      if (denom > 0) {
        const intensity = Math.min(
          MAX_SHRINKAGE,
          DIAGONAL_SHRINKAGE + (1 - DIAGONAL_SHRINKAGE) * n / (n + overlapKeys.length),
        );
        corr[i][j] = corr[j][i] = (1 - intensity) * cxy / denom;
      }
    }
  }

  // Project to PSD in correlation space and restore unit diagonal.
  if (n > 1) {
    const { values, vectors } = jacobiEigenSymmetric(corr);
    let minEig = Infinity;
    for (let i = 0; i < n; i++) if (values[i] < minEig) minEig = values[i];
    if (minEig < 1e-8) {
      const clamped = Array.from({ length: n }, () => new Float64Array(n));
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          let sum = 0;
          for (let k = 0; k < n; k++) {
            sum += vectors[i][k] * Math.max(values[k], 1e-8) * vectors[j][k];
          }
          clamped[i][j] = sum;
        }
      }
      const diag = clamped.map((row, i) => Math.sqrt(row[i]));
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          corr[i][j] = clamped[i][j] / (diag[i] * diag[j]);
        }
      }
    }
  }

  return Array.from({ length: n }, (_, i) => {
    const row = new Float64Array(n);
    for (let j = 0; j < n; j++) {
      row[j] = 252 * corr[i][j] * vol[i] * vol[j];
    }
    return row;
  });
}

export function annualizedMedian(median, horizon) {
  if (!Number.isFinite(horizon) || horizon <= 0) {
    throw new Error('Horizon must be a positive number of sessions.');
  }
  if (!Number.isFinite(median) || median <= -1) {
    throw new Error('Median return must be finite and greater than -1.');
  }
  const result = Math.pow(1 + median, 252 / horizon) - 1;
  if (!Number.isFinite(result)) throw new Error('Expected return must be finite.');
  return result;
}

export function propose(positions, { cash = 0, useSignals = false } = {}) {
  if (!Number.isFinite(cash) || cash < 0) {
    throw new Error('Enter a nonnegative cash amount.');
  }
  const values = positions.map(p => {
    if (!Number.isFinite(p.shares) || p.shares < 0) {
      throw new Error(`Invalid share count for ${p.ticker}.`);
    }
    if (p.price !== null && (!Number.isFinite(p.price) || p.price <= 0)) {
      throw new Error(`Invalid price for ${p.ticker}.`);
    }
    return p.shares * (p.price || 0);
  });
  const total = cash + values.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(total)) throw new Error('The portfolio total must be finite.');

  const targets = values.slice();
  const reasons = positions.map(() => 'Existing holding');
  let reserve = cash;

  if (useSignals && cash > 0) {
    let bestIdx = -1;
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      if (p.signal === 'Buy' && p.price !== null && p.median !== null) {
        if (
          bestIdx < 0 ||
          p.median > positions[bestIdx].median ||
          (p.median === positions[bestIdx].median && p.ticker < positions[bestIdx].ticker)
        ) {
          bestIdx = i;
        }
      }
    }
    if (bestIdx >= 0) {
      targets[bestIdx] += cash;
      reserve = 0;
      reasons[bestIdx] = 'Buy signal · ranked by historical median';
    }
  }

  return {
    total,
    reserve,
    targets: positions.map((p, i) => ({
      ticker: p.ticker,
      price: p.price,
      current: values[i],
      target: targets[i],
      reason: reasons[i],
    })),
  };
}

/**
 * Project vector x (length 2n: buys b_0..b_{n-1}, sells s_0..s_{n-1}) onto:
 *   - box: low[k] <= x[k] <= high[k]
 *   - budget halfspace: sum(b_i - s_i) <= budgetRhs
 *   - turnover halfspace: sum(b_i + s_i) <= turnoverRhs
 * Uses Dykstra's cyclic projection algorithm.
 */
function projectConstraints(x0, low, high, budgetRhs, turnoverRhs, n) {
  const m = 2 * n;
  const x = Float64Array.from(x0);
  const pBox = new Float64Array(m);
  const pBud = new Float64Array(m);
  const pTur = new Float64Array(m);

  for (let iter = 0; iter < 120; iter++) {
    let maxChange = 0;

    // 1. Box projection
    for (let k = 0; k < m; k++) {
      const y = x[k] + pBox[k];
      const clamped = y < low[k] ? low[k] : y > high[k] ? high[k] : y;
      pBox[k] = y - clamped;
      const diff = Math.abs(clamped - x[k]);
      if (diff > maxChange) maxChange = diff;
      x[k] = clamped;
    }

    // 2. Budget halfspace: sum(b) - sum(s) <= budgetRhs
    let budDot = 0;
    for (let i = 0; i < n; i++) {
      budDot += (x[i] + pBud[i]) - (x[i + n] + pBud[i + n]);
    }
    if (budDot > budgetRhs) {
      const step = (budDot - budgetRhs) / m;
      for (let i = 0; i < n; i++) {
        const yb = x[i] + pBud[i];
        const ys = x[i + n] + pBud[i + n];
        const nb = yb - step;
        const ns = ys + step;
        pBud[i] = yb - nb;
        pBud[i + n] = ys - ns;
        maxChange = Math.max(maxChange, Math.abs(nb - x[i]), Math.abs(ns - x[i + n]));
        x[i] = nb;
        x[i + n] = ns;
      }
    } else {
      for (let k = 0; k < m; k++) {
        const y = x[k] + pBud[k];
        pBud[k] = 0;
        maxChange = Math.max(maxChange, Math.abs(y - x[k]));
        x[k] = y;
      }
    }

    // 3. Turnover halfspace: sum(b) + sum(s) <= turnoverRhs
    let turDot = 0;
    for (let k = 0; k < m; k++) turDot += x[k] + pTur[k];
    if (turDot > turnoverRhs) {
      const step = (turDot - turnoverRhs) / m;
      for (let k = 0; k < m; k++) {
        const y = x[k] + pTur[k];
        const nk = y - step;
        pTur[k] = y - nk;
        maxChange = Math.max(maxChange, Math.abs(nk - x[k]));
        x[k] = nk;
      }
    } else {
      for (let k = 0; k < m; k++) {
        const y = x[k] + pTur[k];
        pTur[k] = 0;
        maxChange = Math.max(maxChange, Math.abs(y - x[k]));
        x[k] = y;
      }
    }

    if (maxChange < 1e-12) break;
  }
  return x;
}

function isFeasible(x, low, high, budgetRhs, turnoverRhs, n, tol = 1e-6) {
  let bud = 0;
  let tur = 0;
  for (let i = 0; i < n; i++) {
    const b = x[i];
    const s = x[i + n];
    if (b < low[i] - tol || b > high[i] + tol) return false;
    if (s < low[i + n] - tol || s > high[i + n] + tol) return false;
    bud += b - s;
    tur += b + s;
  }
  return bud <= budgetRhs + tol && tur <= turnoverRhs + tol;
}

/**
 * Solve the long-only mean-variance QP with L1 trading costs, sale penalties,
 * cash reserve, position cap, turnover cap, and minimum trade size.
 */
export function optimizeWeights(previous, expected, covariance, equity, settings, salePenalties = null) {
  const n = previous.length;
  const taxes = salePenalties ? Float64Array.from(salePenalties) : new Float64Array(n);
  if (!Number.isFinite(equity) || equity <= 0 || n === 0) {
    throw new Error('Invalid optimization inputs.');
  }
  const prevSum = previous.reduce((a, b) => a + b, 0);
  if (previous.some(v => !Number.isFinite(v) || v < 0) || prevSum > 1 + 1e-9 || taxes.some(v => !Number.isFinite(v) || v < 0)) {
    throw new Error('Invalid optimization inputs.');
  }

  const cap = settings.maximum_position == null ? 1.0 : settings.maximum_position;
  const stockBudget = 1 - settings.minimum_cash;
  const maxGrossTrade = 2 * settings.maximum_turnover;
  if (prevSum - stockBudget > maxGrossTrade + 1e-9) {
    throw new Error('Minimum cash reserve conflicts with the maximum turnover limit.');
  }
  const excessPos = previous.reduce((acc, v) => acc + Math.max(0, v - cap), 0);
  if (excessPos > maxGrossTrade + 1e-9) {
    throw new Error('Maximum position limit conflicts with the maximum turnover limit.');
  }

  const budgetRhs = stockBudget - prevSum;
  const riskAversion = settings.risk_aversion;
  const tradingCost = settings.trading_cost;
  const friction = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) {
    friction[i] = tradingCost;
    friction[i + n] = tradingCost + taxes[i];
  }

  // Estimate Lipschitz constant L = 2 * risk_aversion * lambda_max(Sigma)
  let frobSq = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) frobSq += covariance[i][j] * covariance[i][j];
  }
  let maxEig = Math.sqrt(frobSq);
  if (n > 0 && maxEig > 0) {
    const { values } = jacobiEigenSymmetric(covariance);
    maxEig = Math.max(...values, 0);
  }
  const lipschitz = Math.max(2 * riskAversion * maxEig, 1e-4);
  const stepSize = 1 / lipschitz;

  const baseLow = new Float64Array(2 * n);
  const baseHigh = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) {
    baseLow[i] = 0;
    baseHigh[i] = Math.max(0, cap - previous[i]);
    baseLow[i + n] = Math.max(0, previous[i] - cap);
    baseHigh[i + n] = previous[i];
  }

  function gradient(x) {
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = previous[i] + x[i] - x[i + n];
    const gw = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let covW = 0;
      for (let j = 0; j < n; j++) covW += covariance[i][j] * w[j];
      gw[i] = riskAversion * covW - expected[i];
    }
    const g = new Float64Array(2 * n);
    for (let i = 0; i < n; i++) {
      g[i] = gw[i] + friction[i];
      g[i + n] = -gw[i] + friction[i + n];
    }
    return g;
  }

  function solveSubproblem(low, high, initial) {
    const m = 2 * n;
    for (let k = 0; k < m; k++) {
      if (low[k] > high[k] + 1e-12) return { success: false, x: initial };
    }
    let x = projectConstraints(initial, low, high, budgetRhs, maxGrossTrade, n);
    if (!isFeasible(x, low, high, budgetRhs, maxGrossTrade, n, 1e-5)) {
      return { success: false, x };
    }
    let y = Float64Array.from(x);
    let t = 1;
    const cand = new Float64Array(m);

    for (let iter = 0; iter < 1500; iter++) {
      const g = gradient(y);
      for (let k = 0; k < m; k++) cand[k] = y[k] - stepSize * g[k];
      const nextX = projectConstraints(cand, low, high, budgetRhs, maxGrossTrade, n);

      let diffMax = 0;
      let restartDot = 0;
      for (let k = 0; k < m; k++) {
        const dx = nextX[k] - x[k];
        if (Math.abs(dx) > diffMax) diffMax = Math.abs(dx);
        restartDot += (y[k] - nextX[k]) * dx;
      }

      if (restartDot > 0) {
        t = 1;
        y = Float64Array.from(nextX);
      } else {
        const nextT = 0.5 * (1 + Math.sqrt(1 + 4 * t * t));
        const beta = (t - 1) / nextT;
        for (let k = 0; k < m; k++) {
          y[k] = nextX[k] + beta * (nextX[k] - x[k]);
        }
        t = nextT;
      }
      x = nextX;
      if (diffMax < 1e-11 && iter > 10) break;
    }

    const ok = isFeasible(x, low, high, budgetRhs, maxGrossTrade, n, 1e-5);
    return { success: ok, x };
  }

  function warmStart(low, high, netChanges) {
    const out = new Float64Array(2 * n);
    for (let i = 0; i < n; i++) {
      const b = Math.max(netChanges[i], 0);
      const s = Math.max(-netChanges[i], 0);
      out[i] = Math.min(Math.max(b, low[i]), high[i]);
      out[i + n] = Math.min(Math.max(s, low[i + n]), high[i + n]);
    }
    return out;
  }

  let low = Float64Array.from(baseLow);
  let high = Float64Array.from(baseHigh);
  let solution = solveSubproblem(low, high, new Float64Array(2 * n));
  const fixed = new Set();
  const tolerance = 1e-6;
  const floor = settings.minimum_trade / equity;
  const floorCushion = Math.max(0.005 / equity, 1e-7);

  for (let round = 0; round <= n; round++) {
    if (!solution.success) {
      throw new Error('Optimizer could not satisfy the portfolio constraints and minimum trade.');
    }
    const changes = new Float64Array(n);
    const belowMin = [];
    for (let i = 0; i < n; i++) {
      changes[i] = solution.x[i] - solution.x[i + n];
      const absChg = Math.abs(changes[i]);
      if (absChg > tolerance && absChg + floorCushion < floor) {
        belowMin.push(i);
      }
    }
    if (!belowMin.length) {
      const weights = new Array(n);
      let weightSum = 0;
      let grossChg = 0;
      for (let i = 0; i < n; i++) {
        const w = Math.abs(changes[i]) <= tolerance ? previous[i] : Math.max(0, previous[i] + changes[i]);
        weights[i] = w;
        weightSum += w;
        grossChg += Math.abs(w - previous[i]);
      }
      if (
        weights.some(w => w < -1e-5 || w > cap + 1e-5) ||
        weightSum > stockBudget + 1e-4 ||
        grossChg / 2 > settings.maximum_turnover + 1e-4
      ) {
        throw new Error('Optimizer returned a target outside the portfolio constraints.');
      }
      return weights;
    }

    const eligible = belowMin.filter(i => !fixed.has(i));
    if (!eligible.length) break;
    eligible.sort((a, b) => (
      Math.abs(changes[a]) - Math.abs(changes[b]) ||
      expected[a] - expected[b] ||
      previous[a] - previous[b] ||
      covariance[a][a] - covariance[b][b]
    ));
    const idx = eligible[0];
    fixed.add(idx);

    const frozenLow = Float64Array.from(low);
    const frozenHigh = Float64Array.from(high);
    frozenLow[idx] = frozenHigh[idx] = 0;
    frozenLow[idx + n] = frozenHigh[idx + n] = 0;
    const candidate = solveSubproblem(frozenLow, frozenHigh, warmStart(frozenLow, frozenHigh, changes));
    if (candidate.success) {
      low = frozenLow;
      high = frozenHigh;
      solution = candidate;
      continue;
    }

    const dir = changes[idx] > 0 ? idx : idx + n;
    const opp = changes[idx] > 0 ? idx + n : idx;
    if (floor > high[dir]) {
      throw new Error('Optimizer could not satisfy the portfolio constraints and minimum trade.');
    }
    low[dir] = Math.max(low[dir], floor);
    low[opp] = high[opp] = 0;
    solution = solveSubproblem(low, high, warmStart(low, high, changes));
  }
  throw new Error('Optimizer could not meet the minimum trade after fixing each asset once.');
}

function optimizeAllocation(positions, expected, covariance, { cash = 0, settings, salePenalties = null }) {
  const current = propose(positions, { cash });
  const values = current.targets.map(t => t.current);
  if (current.total <= 0 || positions.some(p => p.price === null)) {
    throw new Error('Optimization requires priced assets and positive equity.');
  }
  const weights = optimizeWeights(
    values.map(v => v / current.total),
    expected,
    covariance,
    current.total,
    settings,
    salePenalties,
  );
  const targets = positions.map((p, i) => ({
    ticker: p.ticker,
    price: p.price,
    current: values[i],
    target: weights[i] * current.total,
    reason: 'Risk-adjusted target',
  }));
  const targetSum = targets.reduce((acc, t) => acc + t.target, 0);
  return {
    total: current.total,
    reserve: Math.max(0, current.total - targetSum),
    targets,
  };
}

function optimizedProposal(positions, barsBySymbol, valuationDate, basis, horizon, cash, options, defaults) {
  if (!options || typeof options !== 'object') {
    throw new Error('Expected optimization settings.');
  }
  const settings = { ...defaults };
  for (const key of ['risk_aversion', 'trading_cost', 'minimum_cash', 'maximum_turnover', 'minimum_trade']) {
    if (options[key] !== undefined && options[key] !== null) {
      settings[key] = validateNumber(options[key], 0);
    }
  }
  if (options.maximum_position !== undefined) {
    settings.maximum_position = options.maximum_position === null ? null : validateNumber(options.maximum_position, 0);
  }
  const salePenalties = options.sale_penalties || {};
  const penalties = Object.create(null);
  for (const [sym, val] of Object.entries(salePenalties)) {
    const v = validateNumber(val, 0);
    if (v > 1) throw new Error('Sale penalties must be fractions between zero and one.');
    penalties[validateTicker(sym)] = v;
  }
  const gainTaxRate = validateNumber(options.gain_tax_rate ?? 0, 0);
  if (gainTaxRate > 1) {
    throw new Error('Gain tax rate must be a fraction between zero and one.');
  }
  if (!valuationDate || basis === 'snapshot') {
    throw new Error('Load daily closing history before optimizing the portfolio.');
  }
  const eligible = positions.filter(p => (
    p.shares > 0 || (p.date === valuationDate && p.basis === basis && p.model.signal === 'Buy')
  ));
  if (!eligible.length) {
    throw new Error('Optimization needs held assets or eligible Buy candidates.');
  }
  if (gainTaxRate > 0) {
    const missingBasis = eligible
      .filter(p => p.shares > 0 && p.cost_basis === null && !(p.ticker in penalties))
      .map(p => p.ticker);
    if (missingBasis.length) {
      throw new Error(
        `Load raw price and split history to estimate cost basis for ${missingBasis.join(', ')}, or clear the gain tax rate.`
      );
    }
    for (const p of eligible) {
      if (p.cost_basis !== null && !(p.ticker in penalties)) {
        const gainFrac = Math.max(0, 1 - p.cost_basis.per_share / p.price);
        penalties[p.ticker] = gainTaxRate * gainFrac;
      }
    }
  }

  const cov = estimateCovariance(eligible.map(p => barsBySymbol[p.ticker]), valuationDate);
  const expected = eligible.map(p => (
    p.model.median !== null ? annualizedMedian(p.model.median, horizon) : 0
  ));
  const allocation = optimizeAllocation(
    eligible.map(p => ({ ticker: p.ticker, shares: p.shares, price: p.price })),
    expected,
    cov,
    {
      cash,
      settings,
      salePenalties: eligible.map(p => penalties[p.ticker] || 0),
    },
  );
  return {
    allocation,
    optimizerConfig: { ...settings, sale_penalties: penalties, gain_tax_rate: gainTaxRate },
  };
}

export function runLocalResearch(payload, today = todayIso(), settings = DEFAULT_SETTINGS) {
  const book = payload.positions || {};
  const histories = payload.histories || {};
  const active = validateTicker(payload.active);
  const horizon = payload.horizon ?? settings.horizon ?? 126;
  const demo = Boolean(payload.demo);
  const useSignals = Boolean(payload.use_signals);
  const optimization = payload.optimization ?? null;
  const cash = validateNumber(payload.cash ?? 0, 0);
  const chartSessions = payload.chart_sessions ?? 252;

  const barsBySymbol = Object.create(null);
  const positions = [];
  for (const [symbol, rawShares] of Object.entries(book)) {
    validateTicker(symbol);
    const shares = validateNumber(rawShares, 0);
    const bars = demo
      ? sampleHistory(symbol, today)
      : normalizeHistory(histories[symbol] || [], today);
    barsBySymbol[symbol] = bars;
    const latest = bars.length ? bars[bars.length - 1] : null;
    const price = latest ? (latest.raw_close || latest.close) : (SNAPSHOT[symbol] ?? null);
    const model = predictHistoricalAnalog(bars, horizon, today);
    positions.push({
      ticker: symbol,
      shares,
      price,
      date: latest ? latest.date : price !== null ? SNAPSHOT_DATE : null,
      snapshot: latest === null && price !== null,
      basis: latest && latest.raw_close !== null ? 'raw' : latest ? 'history' : 'snapshot',
      model,
      cost_basis: null,
    });
  }

  const held = positions.filter(p => p.shares > 0);
  const missing = held.filter(p => p.price === null).map(p => p.ticker);
  const dates = new Set(held.map(p => p.date));
  const sources = new Set(held.map(p => p.basis));
  const total = held.reduce((acc, p) => acc + p.shares * (p.price || 0), 0);
  const comparable = !missing.length && dates.size <= 1 && sources.size <= 1 && Number.isFinite(total);
  const valuationDate = comparable && dates.size === 1 ? [...dates][0] : null;

  for (const p of positions) {
    p.weight = comparable && total && p.price !== null ? (p.shares * p.price) / total : null;
  }

  const activeBars = barsBySymbol[active] || [];
  const activeCloses = activeBars.map(b => b.close);
  const fast = movingAverages(activeCloses, FAST_WINDOW);
  const slow = movingAverages(activeCloses, SLOW_WINDOW);
  const startIdx = chartSessions > 0 ? Math.max(0, activeBars.length - chartSessions) : 0;
  const chart = [];
  for (let i = startIdx; i < activeBars.length; i++) {
    chart.push({
      date: activeBars[i].date,
      close: activeBars[i].close,
      fast: fast[i],
      slow: slow[i],
    });
  }

  let proposal = null;
  let allocation = null;
  let optimizerConfig = null;
  let error = null;
  let optDate = valuationDate;
  let optBasis = sources.size === 1 ? [...sources][0] : null;

  if (missing.length) {
    error = `Load closing prices for ${missing.join(', ')} to calculate the adjusted portfolio.`;
  } else if (!Number.isFinite(total + cash)) {
    error = 'The portfolio total must be finite.';
  } else if (!comparable) {
    error = 'Use a common closing date and price source for all holdings. ' +
      held.map(p => `${p.ticker} ${p.snapshot ? 'snapshot' : p.date}`).join(' · ');
  } else if (total + cash === 0) {
    error = 'Add a priced position or enter cash to allocate.';
  } else if (optimization !== null) {
    if (!held.length) {
      const candidates = positions.filter(p => p.model.signal === 'Buy' && p.date);
      if (candidates.length) {
        candidates.sort((a, b) => (
          b.date.localeCompare(a.date) || (b.basis === 'raw' ? 1 : 0) - (a.basis === 'raw' ? 1 : 0)
        ));
        optDate = candidates[0].date;
        optBasis = candidates[0].basis;
      }
    }
    try {
      const res = optimizedProposal(
        positions,
        barsBySymbol,
        optDate,
        optBasis,
        horizon,
        cash,
        optimization,
        settings.optimization || DEFAULT_SETTINGS.optimization,
      );
      allocation = res.allocation;
      optimizerConfig = res.optimizerConfig;
    } catch (failure) {
      error = failure.message;
    }
  } else {
    allocation = propose(
      positions.map(p => ({
        ticker: p.ticker,
        shares: p.shares,
        price: p.price,
        signal: !p.snapshot && p.date === valuationDate ? p.model.signal : null,
        median: p.model.median,
      })),
      { cash, useSignals },
    );
  }

  if (allocation !== null) {
    const rows = [];
    for (const target of allocation.targets) {
      if (target.current || target.target) {
        rows.push({
          ...target,
          target_shares: target.target / target.price,
        });
      }
    }
    rows.push({
      ticker: 'Cash',
      current: cash,
      target: allocation.reserve,
      reason: 'Available cash after changes',
      target_shares: null,
    });
    for (const row of rows) {
      row.current_weight = row.current / allocation.total;
      row.target_weight = row.target / allocation.total;
      row.delta = row.target - row.current;
    }
    const reinvested = allocation.targets.reduce((acc, t) => acc + Math.max(0, t.target - t.current), 0);
    const largestTarget = allocation.targets.reduce((acc, t) => Math.max(acc, t.target), 0);
    const grossDelta = allocation.targets.reduce((acc, t) => acc + Math.abs(t.target - t.current), 0);
    const taxDrag = optimizerConfig
      ? allocation.targets.reduce(
        (acc, t) => acc + Math.max(0, t.current - t.target) * (optimizerConfig.sale_penalties[t.ticker] || 0),
        0,
      )
      : 0;

    proposal = {
      total: allocation.total,
      reserve: allocation.reserve,
      rows,
      largest_weight: largestTarget / allocation.total,
      reinvested,
      available: allocation.reserve + reinvested,
      use_signals: useSignals && optimization === null,
      optimized: optimization !== null,
      date: optimization !== null ? optDate : valuationDate,
      price_source: optimization !== null ? optBasis : (sources.size === 1 ? [...sources][0] : null),
      turnover: grossDelta / (2 * allocation.total),
      cash_weight: allocation.reserve / allocation.total,
      estimated_tax_drag: taxDrag,
    };
  }

  const heldSet = new Set(held.map(p => p.ticker));
  const riskWarnings = overlapWarnings(barsBySymbol, heldSet, valuationDate || today);
  const priceSource = sources.size === 1 && sources.has('snapshot')
    ? 'snapshot'
    : demo
      ? 'synthetic'
      : sources.size === 1 && sources.has('raw')
        ? 'raw'
        : 'history';

  return {
    schema_version: 1,
    positions,
    chart,
    history_count: activeBars.length,
    history_start: activeBars.length ? activeBars[0].date : null,
    total: Number.isFinite(total) ? total : null,
    date: valuationDate,
    comparable,
    price_source: priceSource,
    proposal,
    proposal_error: error,
    risk_warnings: riskWarnings,
    manifest: {
      code_sha: null,
      data_snapshot_sha256: null,
      engine: 'browser-js-v1',
      config: {
        positions: book,
        cash,
        horizon,
        demo,
        use_signals: useSignals,
        optimization: optimizerConfig,
        as_of: today,
      },
      random_seed: demo ? 'ticker character sum' : null,
      alpha_version: 'historical-analog-50-200-v1',
    },
  };
}
