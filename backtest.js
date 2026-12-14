/**
 * Interactive Walk-Forward Backtest Explorer.
 * Renders multi-strategy equity curves, underwater drawdowns, sortable risk scorecards,
 * benchmark attribution, fold-by-fold stability charts, and rebalance provenance.
 */

const STRATEGY_META = {
  mvo_ridge: { label: 'MVO · Ridge Alpha', short: 'MVO Ridge', color: '#9ef0d4', dash: [] },
  mvo_analog: { label: 'MVO · Historical Analog', short: 'MVO Analog', color: '#7ab8ff', dash: [] },
  equal_weight_rebalanced: { label: 'Equal-Weight Rebalanced', short: 'EW Rebal', color: '#ffd18a', dash: [6, 3] },
  equal_weight_buy_and_hold: { label: 'Equal-Weight Buy & Hold', short: 'EW B&H', color: '#c7b5ff', dash: [3, 3] },
  market_buy_and_hold: { label: 'Market Buy & Hold', short: 'Market B&H', color: '#ff9eb5', dash: [8, 3, 2, 3] },
};

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const usdExact = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const pct1 = v => new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 }).format(v);
const pct2 = v => new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 2 }).format(v);
const num2 = v => new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);

function fmtMetric(value, kind) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (kind === 'pct') return pct2(value);
  if (kind === 'usd') return usdExact.format(value);
  if (kind === 'int') return String(Math.round(value));
  return num2(value);
}

function strategyMeta(key) {
  return STRATEGY_META[key] || { label: key, short: key, color: '#9ef0d4', dash: [] };
}

function computeDrawdownSeries(curve) {
  let peak = curve.length ? curve[0].equity : 1;
  return curve.map(pt => {
    if (pt.equity > peak) peak = pt.equity;
    return { date: pt.date, value: peak > 0 ? (pt.equity / peak) - 1 : 0, equity: pt.equity };
  });
}

export class BacktestExplorer {
  constructor(root) {
    this.root = root;
    this.bundle = null;
    this.horizon = '126';
    this.chartMode = 'equity'; // 'equity' | 'drawdown'
    this.scaleMode = 'linear'; // 'linear' | 'log'
    this.foldMetric = 'total_return';
    this.selectedFold = 0;
    this.sortCol = 'sharpe_zero_rf';
    this.sortDir = -1;
    this.hiddenStrategies = new Set();
    this.rebalanceStrategy = 'mvo_ridge';
    this.hoverIndex = null;
    this._chartGeom = null;
    this._boundResize = () => this.drawAllCharts();
  }

  setData(bundle) {
    this.bundle = bundle;
    const keys = Object.keys(bundle?.horizons || {});
    if (!keys.length) {
      this.renderEmpty('No precomputed walk-forward reports were found.');
      return;
    }
    const preferred = String(bundle.default_horizon ?? '126');
    this.horizon = keys.includes(preferred) ? preferred : keys[0];
    this.selectedFold = 0;
    this.hiddenStrategies.clear();
    this.render();
    window.removeEventListener('resize', this._boundResize);
    window.addEventListener('resize', this._boundResize);
  }

  renderEmpty(message) {
    this.root.innerHTML = `<div class="bt-empty"><p class="muted"></p></div>`;
    this.root.querySelector('p').textContent = message;
  }

  currentReport() {
    return this.bundle?.horizons?.[this.horizon] || null;
  }

  strategyKeys(report) {
    return Object.keys(report?.strategies || {});
  }

  visibleStrategyKeys(report) {
    return this.strategyKeys(report).filter(k => !this.hiddenStrategies.has(k));
  }

  render() {
    const report = this.currentReport();
    if (!report) {
      this.renderEmpty('Select a walk-forward report to explore.');
      return;
    }
    const horizons = Object.keys(this.bundle.horizons).sort((a, b) => Number(a) - Number(b));
    const horizonLabels = { '63': '3 months (63d)', '126': '6 months (126d)', '252': '1 year (252d)' };
    const cfg = report.manifest?.config || {};
    const symbols = (cfg.symbols || []).join(', ');
    const folds = report.folds || [];
    if (this.selectedFold >= folds.length) this.selectedFold = 0;

    const strategies = this.strategyKeys(report);
    if (!strategies.includes(this.rebalanceStrategy)) {
      this.rebalanceStrategy = strategies[0] || 'mvo_ridge';
    }

    this.root.innerHTML = `
      <div class="bt-header">
        <div>
          <h2>Walk-forward strategy evaluation</h2>
          <p class="muted bt-subtitle">
            Purged expanding-window out-of-sample backtest · ${symbols} ·
            ${cfg.start || ''} to ${cfg.end || ''} · ${folds.length} folds ·
            ${cfg.embargo ?? 5}-session embargo · ${cfg.slippage_bps ?? 0} bps slippage${cfg.integer_shares ? ' · integer shares' : ''}
          </p>
        </div>
        <div class="bt-controls">
          <label>Horizon
            <select id="bt-horizon">
              ${horizons.map(h => `<option value="${h}"${h === this.horizon ? ' selected' : ''}>${horizonLabels[h] || h + ' sessions'}</option>`).join('')}
            </select>
          </label>
          <div class="bt-seg" role="group" aria-label="Chart view">
            <button type="button" data-mode="equity" aria-pressed="${this.chartMode === 'equity'}">Equity</button>
            <button type="button" data-mode="drawdown" aria-pressed="${this.chartMode === 'drawdown'}">Drawdown</button>
          </div>
          <div class="bt-seg" role="group" aria-label="Y-axis scale" id="bt-scale-group"${this.chartMode === 'drawdown' ? ' hidden' : ''}>
            <button type="button" data-scale="linear" aria-pressed="${this.scaleMode === 'linear'}">Linear</button>
            <button type="button" data-scale="log" aria-pressed="${this.scaleMode === 'log'}">Log</button>
          </div>
        </div>
      </div>

      <div class="bt-kpis" id="bt-kpis"></div>

      <div class="bt-chart-card">
        <div class="bt-legend" id="bt-legend" role="group" aria-label="Toggle strategies"></div>
        <div class="bt-canvas-wrap">
          <canvas id="bt-main-chart" role="img" aria-label="Walk-forward equity and drawdown comparison across strategies"></canvas>
          <div id="bt-tooltip" class="chart-tooltip" hidden></div>
        </div>
        <p class="muted bt-footnote">Shaded bands mark out-of-sample walk-forward test folds. Hover or drag across the chart to inspect exact daily values. Click any legend pill to toggle a strategy.</p>
      </div>

      <div class="bt-section">
        <div class="bt-section-head">
          <h3>Out-of-sample performance scorecard</h3>
          <span class="muted">Click any column header to sort</span>
        </div>
        <div class="scroll"><table id="bt-scorecard" class="bt-table"></table></div>
      </div>

      <div class="bt-grid-2">
        <div class="bt-section">
          <h3>Benchmark attribution</h3>
          <p class="muted">Active return, tracking error, and information ratio relative to equal-weight buy &amp; hold.</p>
          <div class="scroll"><table id="bt-attribution" class="bt-table"></table></div>
        </div>

        <div class="bt-section">
          <div class="bt-section-head">
            <h3>Fold-by-fold stability</h3>
            <label>Metric
              <select id="bt-fold-metric">
                <option value="total_return"${this.foldMetric === 'total_return' ? ' selected' : ''}>Total return</option>
                <option value="sharpe_zero_rf"${this.foldMetric === 'sharpe_zero_rf' ? ' selected' : ''}>Sharpe ratio</option>
                <option value="max_drawdown"${this.foldMetric === 'max_drawdown' ? ' selected' : ''}>Max drawdown</option>
                <option value="cagr"${this.foldMetric === 'cagr' ? ' selected' : ''}>CAGR</option>
              </select>
            </label>
          </div>
          <canvas id="bt-fold-chart" class="bt-fold-canvas" role="img" aria-label="Strategy performance by walk-forward fold"></canvas>
        </div>
      </div>

      <div class="bt-section">
        <div class="bt-section-head">
          <h3>Fold inspector</h3>
          <div class="bt-fold-pills" id="bt-fold-pills" role="tablist" aria-label="Walk-forward folds"></div>
        </div>
        <p id="bt-fold-meta" class="muted"></p>
        <div class="scroll"><table id="bt-fold-table" class="bt-table"></table></div>
      </div>

      <details class="bt-details">
        <summary>Rebalance history &amp; turnover log</summary>
        <div class="bt-rebal-controls">
          <label>Strategy
            <select id="bt-rebal-strategy">
              ${strategies.map(k => `<option value="${k}"${k === this.rebalanceStrategy ? ' selected' : ''}>${strategyMeta(k).label}</option>`).join('')}
            </select>
          </label>
          <span id="bt-rebal-count" class="muted"></span>
        </div>
        <div class="scroll"><table id="bt-rebal-table" class="bt-table"></table></div>
      </details>

      <details class="bt-details">
        <summary>Reproducibility manifest &amp; model versions</summary>
        <pre id="bt-manifest" class="bt-manifest"></pre>
      </details>
    `;

    this.bindControls();
    this.renderKpis(report);
    this.renderLegend(report);
    this.renderScorecard(report);
    this.renderAttribution(report);
    this.renderFoldInspector(report);
    this.renderRebalances(report);
    this.root.querySelector('#bt-manifest').textContent = JSON.stringify(
      { model_versions: report.model_versions, price_basis: report.price_basis, fill: report.fill, manifest: report.manifest },
      null,
      2,
    );
    this.drawAllCharts();
  }

  bindControls() {
    this.root.querySelector('#bt-horizon').onchange = e => {
      this.horizon = e.target.value;
      this.selectedFold = 0;
      this.hoverIndex = null;
      this.render();
    };
    this.root.querySelectorAll('[data-mode]').forEach(btn => {
      btn.onclick = () => {
        this.chartMode = btn.dataset.mode;
        this.root.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
        this.root.querySelector('#bt-scale-group').hidden = this.chartMode === 'drawdown';
        this.drawMainChart();
      };
    });
    this.root.querySelectorAll('[data-scale]').forEach(btn => {
      btn.onclick = () => {
        this.scaleMode = btn.dataset.scale;
        this.root.querySelectorAll('[data-scale]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
        this.drawMainChart();
      };
    });
    this.root.querySelector('#bt-fold-metric').onchange = e => {
      this.foldMetric = e.target.value;
      this.drawFoldChart();
    };
    this.root.querySelector('#bt-rebal-strategy').onchange = e => {
      this.rebalanceStrategy = e.target.value;
      this.renderRebalances(this.currentReport());
    };

    const canvas = this.root.querySelector('#bt-main-chart');
    const onMove = clientX => {
      if (!this._chartGeom) return;
      const rect = canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const { padL, plotW, count } = this._chartGeom;
      if (count < 2) return;
      const frac = Math.min(1, Math.max(0, (x - padL) / plotW));
      const idx = Math.round(frac * (count - 1));
      if (idx !== this.hoverIndex) {
        this.hoverIndex = idx;
        this.drawMainChart();
        this.updateTooltip(idx, rect);
      }
    };
    canvas.onmousemove = e => onMove(e.clientX);
    canvas.ontouchmove = e => {
      if (e.touches[0]) onMove(e.touches[0].clientX);
    };
    canvas.onmouseleave = () => {
      this.hoverIndex = null;
      this.root.querySelector('#bt-tooltip').hidden = true;
      this.drawMainChart();
    };
  }

  renderKpis(report) {
    const entries = Object.entries(report.strategies);
    const bestSharpe = entries.reduce((a, b) => ((b[1].metrics.sharpe_zero_rf ?? -Infinity) > (a[1].metrics.sharpe_zero_rf ?? -Infinity) ? b : a));
    const bestRet = entries.reduce((a, b) => (b[1].metrics.total_return > a[1].metrics.total_return ? b : a));
    const bestDd = entries.reduce((a, b) => (b[1].metrics.max_drawdown < a[1].metrics.max_drawdown ? b : a));
    const lowestCost = entries.filter(([k]) => !k.includes('buy_and_hold'))
      .reduce((a, b) => (b[1].metrics.total_transaction_costs < a[1].metrics.total_transaction_costs ? b : a), entries[0]);

    const cards = [
      ['Best Sharpe ratio', num2(bestSharpe[1].metrics.sharpe_zero_rf), strategyMeta(bestSharpe[0]).short],
      ['Top total return', pct1(bestRet[1].metrics.total_return), `${strategyMeta(bestRet[0]).short} · CAGR ${pct1(bestRet[1].metrics.cagr)}`],
      ['Smallest max drawdown', pct1(bestDd[1].metrics.max_drawdown), `${strategyMeta(bestDd[0]).short} · ${bestDd[1].metrics.max_drawdown_duration_sessions}d recovery`],
      ['Active trading cost', usdExact.format(lowestCost[1].metrics.total_transaction_costs), `${strategyMeta(lowestCost[0]).short} · avg turnover ${pct1(lowestCost[1].metrics.average_turnover)}`],
    ];
    const container = this.root.querySelector('#bt-kpis');
    container.replaceChildren(...cards.map(([title, value, sub]) => {
      const div = document.createElement('div');
      div.className = 'kpi-card';
      div.innerHTML = `<span class="kpi-label"></span><strong class="kpi-val"></strong><small class="muted"></small>`;
      div.querySelector('.kpi-label').textContent = title;
      div.querySelector('.kpi-val').textContent = value;
      div.querySelector('small').textContent = sub;
      return div;
    }));
  }

  renderLegend(report) {
    const container = this.root.querySelector('#bt-legend');
    container.replaceChildren(...this.strategyKeys(report).map(key => {
      const meta = strategyMeta(key);
      const hidden = this.hiddenStrategies.has(key);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'legend-pill' + (hidden ? ' is-off' : '');
      btn.setAttribute('aria-pressed', String(!hidden));
      const swatch = document.createElement('span');
      swatch.className = 'legend-swatch';
      swatch.style.background = meta.color;
      btn.append(swatch, document.createTextNode(meta.label));
      btn.onclick = () => {
        if (this.hiddenStrategies.has(key)) this.hiddenStrategies.delete(key);
        else if (this.visibleStrategyKeys(report).length > 1) this.hiddenStrategies.add(key);
        this.renderLegend(report);
        this.drawAllCharts();
      };
      return btn;
    }));
  }

  renderScorecard(report) {
    const cols = [
      { key: 'name', label: 'Strategy', kind: 'str', align: 'left' },
      { key: 'total_return', label: 'Total return', kind: 'pct', best: 'max' },
      { key: 'cagr', label: 'CAGR', kind: 'pct', best: 'max' },
      { key: 'annualized_volatility', label: 'Volatility', kind: 'pct', best: 'min' },
      { key: 'sharpe_zero_rf', label: 'Sharpe', kind: 'num', best: 'max' },
      { key: 'sortino_zero_target', label: 'Sortino', kind: 'num', best: 'max' },
      { key: 'calmar', label: 'Calmar', kind: 'num', best: 'max' },
      { key: 'max_drawdown', label: 'Max DD', kind: 'pct', best: 'min' },
      { key: 'max_drawdown_duration_sessions', label: 'DD sessions', kind: 'int', best: 'min' },
      { key: 'average_turnover', label: 'Avg turnover', kind: 'pct' },
      { key: 'total_transaction_costs', label: 'Cost', kind: 'usd' },
    ];
    const rows = this.strategyKeys(report).map(key => ({
      key,
      name: strategyMeta(key).label,
      color: strategyMeta(key).color,
      ...report.strategies[key].metrics,
    }));

    const bestVals = {};
    for (const col of cols) {
      if (!col.best) continue;
      const vals = rows.map(r => r[col.key]).filter(v => Number.isFinite(v));
      if (vals.length) bestVals[col.key] = col.best === 'max' ? Math.max(...vals) : Math.min(...vals);
    }

    rows.sort((a, b) => {
      if (this.sortCol === 'name') return this.sortDir * a.name.localeCompare(b.name);
      const va = a[this.sortCol] ?? -Infinity;
      const vb = b[this.sortCol] ?? -Infinity;
      return this.sortDir * (va - vb);
    });

    const table = this.root.querySelector('#bt-scorecard');
    const thead = document.createElement('thead');
    const hr = thead.insertRow();
    for (const col of cols) {
      const th = document.createElement('th');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sort-btn';
      const arrow = this.sortCol === col.key ? (this.sortDir < 0 ? ' ↓' : ' ↑') : '';
      btn.textContent = col.label + arrow;
      btn.onclick = () => {
        if (this.sortCol === col.key) this.sortDir *= -1;
        else {
          this.sortCol = col.key;
          this.sortDir = col.best === 'min' ? 1 : -1;
        }
        this.renderScorecard(report);
      };
      th.append(btn);
      hr.append(th);
    }
    const tbody = document.createElement('tbody');
    for (const row of rows) {
      const tr = tbody.insertRow();
      for (const col of cols) {
        const td = tr.insertCell();
        if (col.key === 'name') {
          const dot = document.createElement('span');
          dot.className = 'dot';
          dot.style.background = row.color;
          td.append(dot, document.createTextNode(row.name));
        } else {
          td.textContent = fmtMetric(row[col.key], col.kind);
          if (col.best && row[col.key] === bestVals[col.key]) td.className = 'cell-best';
        }
      }
    }
    table.replaceChildren(thead, tbody);
  }

  renderAttribution(report) {
    const table = this.root.querySelector('#bt-attribution');
    const thead = document.createElement('thead');
    const hr = thead.insertRow();
    for (const label of ['Strategy', 'Benchmark', 'Excess return', 'Tracking error', 'Info ratio']) {
      const th = document.createElement('th');
      th.textContent = label;
      hr.append(th);
    }
    const tbody = document.createElement('tbody');
    for (const [key, strat] of Object.entries(report.strategies)) {
      for (const [bench, rel] of Object.entries(strat.relative_metrics || {})) {
        const tr = tbody.insertRow();
        const nameCell = tr.insertCell();
        const dot = document.createElement('span');
        dot.className = 'dot';
        dot.style.background = strategyMeta(key).color;
        nameCell.append(dot, document.createTextNode(strategyMeta(key).short));
        tr.insertCell().textContent = strategyMeta(bench).short;
        const exCell = tr.insertCell();
        exCell.textContent = (rel.excess_return >= 0 ? '+' : '') + fmtMetric(rel.excess_return, 'pct');
        exCell.className = rel.excess_return >= 0 ? 'val-pos' : 'val-neg';
        tr.insertCell().textContent = fmtMetric(rel.annualized_tracking_error, 'pct');
        tr.insertCell().textContent = fmtMetric(rel.information_ratio, 'num');
      }
    }
    table.replaceChildren(thead, tbody);
  }

  renderFoldInspector(report) {
    const folds = report.folds || [];
    const pills = this.root.querySelector('#bt-fold-pills');
    pills.replaceChildren(...folds.map((fold, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      btn.setAttribute('aria-selected', String(idx === this.selectedFold));
      btn.textContent = `Fold ${idx + 1}`;
      btn.title = `${fold.test_start} to ${fold.test_end}`;
      btn.onclick = () => {
        this.selectedFold = idx;
        this.renderFoldInspector(report);
        this.drawMainChart();
      };
      return btn;
    }));

    const fold = folds[this.selectedFold];
    if (!fold) return;
    this.root.querySelector('#bt-fold-meta').textContent =
      `Test window: ${fold.test_start} → ${fold.test_end} · Training: ${fold.train_start} → ${fold.last_training_signal} ` +
      `(${fold.training_sessions} sessions, labels matured by ${fold.last_training_label}) · ` +
      `Ridge universe anchor: ${pct2(fold.ridge_market_anchor)}`;

    const table = this.root.querySelector('#bt-fold-table');
    const thead = document.createElement('thead');
    const hr = thead.insertRow();
    for (const h of ['Strategy', 'Return', 'CAGR', 'Volatility', 'Sharpe', 'Max DD', 'Turnover', 'Cost']) {
      const th = document.createElement('th');
      th.textContent = h;
      hr.append(th);
    }
    const tbody = document.createElement('tbody');
    for (const [key, m] of Object.entries(fold.results || {})) {
      const tr = tbody.insertRow();
      const nc = tr.insertCell();
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = strategyMeta(key).color;
      nc.append(dot, document.createTextNode(strategyMeta(key).label));
      tr.insertCell().textContent = fmtMetric(m.total_return, 'pct');
      tr.insertCell().textContent = fmtMetric(m.cagr, 'pct');
      tr.insertCell().textContent = fmtMetric(m.annualized_volatility, 'pct');
      tr.insertCell().textContent = fmtMetric(m.sharpe_zero_rf, 'num');
      tr.insertCell().textContent = fmtMetric(m.max_drawdown, 'pct');
      tr.insertCell().textContent = fmtMetric(m.average_turnover, 'pct');
      tr.insertCell().textContent = fmtMetric(m.total_transaction_costs, 'usd');
    }
    table.replaceChildren(thead, tbody);
  }

  renderRebalances(report) {
    const strat = report.strategies[this.rebalanceStrategy];
    const trades = strat?.rebalances || [];
    const symbols = report.manifest?.config?.symbols || [];
    this.root.querySelector('#bt-rebal-count').textContent = `${trades.length} rebalance events`;

    const table = this.root.querySelector('#bt-rebal-table');
    const thead = document.createElement('thead');
    const hr = thead.insertRow();
    for (const h of ['Signal date', 'Fill date', 'Turnover', 'Cost', ...symbols.map(s => `${s} target`)]) {
      const th = document.createElement('th');
      th.textContent = h;
      hr.append(th);
    }
    const tbody = document.createElement('tbody');
    for (const t of trades) {
      const tr = tbody.insertRow();
      tr.insertCell().textContent = t.signal_date;
      tr.insertCell().textContent = t.fill_date;
      tr.insertCell().textContent = fmtMetric(t.turnover, 'pct');
      tr.insertCell().textContent = fmtMetric(t.cost, 'usd');
      for (const s of symbols) {
        const w = t.target_weights?.[s];
        tr.insertCell().textContent = w == null ? '—' : pct1(w);
      }
    }
    table.replaceChildren(thead, tbody);
  }

  drawAllCharts() {
    if (!this.currentReport()) return;
    this.drawMainChart();
    this.drawFoldChart();
  }

  drawMainChart() {
    const report = this.currentReport();
    const canvas = this.root.querySelector('#bt-main-chart');
    if (!report || !canvas) return;
    const ratio = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = w * ratio;
    canvas.height = h * ratio;
    const ctx = canvas.getContext('2d');
    ctx.scale(ratio, ratio);
    ctx.clearRect(0, 0, w, h);

    const visible = this.visibleStrategyKeys(report);
    const firstCurve = report.strategies[visible[0]]?.equity_curve || [];
    const count = firstCurve.length;
    if (count < 2) return;

    const padL = 62;
    const padR = 16;
    const padT = 24;
    const padB = 28;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    this._chartGeom = { padL, padR, padT, padB, plotW, plotH, count, w, h };

    const dates = firstCurve.map(p => p.date);
    const dateToIdx = new Map(dates.map((d, i) => [d, i]));
    const xOf = idx => padL + (idx / (count - 1)) * plotW;

    // Draw fold bands
    const folds = report.folds || [];
    folds.forEach((fold, idx) => {
      const i0 = dateToIdx.get(fold.test_start);
      const i1 = dateToIdx.get(fold.test_end);
      if (i0 === undefined || i1 === undefined) return;
      const x0 = xOf(i0);
      const x1 = xOf(i1);
      if (idx === this.selectedFold) {
        ctx.fillStyle = 'rgba(158, 240, 212, 0.07)';
        ctx.fillRect(x0, padT, x1 - x0, plotH);
      } else if (idx % 2 === 1) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.025)';
        ctx.fillRect(x0, padT, x1 - x0, plotH);
      }
      ctx.fillStyle = idx === this.selectedFold ? '#9ef0d4' : '#6c7e99';
      ctx.font = '11px system-ui';
      ctx.textAlign = 'center';
      if (x1 - x0 > 34) ctx.fillText(`F${idx + 1}`, (x0 + x1) / 2, padT - 7);
    });

    const isDrawdown = this.chartMode === 'drawdown';
    const isLog = !isDrawdown && this.scaleMode === 'log';
    const seriesList = visible.map(key => {
      const curve = report.strategies[key].equity_curve;
      const pts = isDrawdown ? computeDrawdownSeries(curve) : curve.map(p => ({ date: p.date, value: p.equity }));
      return { key, meta: strategyMeta(key), pts };
    });

    let lo = Infinity;
    let hi = -Infinity;
    for (const s of seriesList) {
      for (const pt of s.pts) {
        const v = isLog ? Math.log10(Math.max(pt.value, 1)) : pt.value;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    if (isDrawdown) hi = 0;
    const pad = (hi - lo || 1) * 0.06;
    if (!isDrawdown) hi += pad;
    lo -= pad;

    const yOf = rawVal => {
      const v = isLog ? Math.log10(Math.max(rawVal, 1)) : rawVal;
      return padT + ((hi - v) / (hi - lo || 1)) * plotH;
    };

    // Gridlines and Y labels
    ctx.strokeStyle = '#253247';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#8fa1bc';
    ctx.font = '11px system-ui';
    ctx.textAlign = 'right';
    const ticks = 5;
    for (let i = 0; i <= ticks; i++) {
      const frac = i / ticks;
      const y = padT + frac * plotH;
      const val = hi - frac * (hi - lo);
      const displayVal = isLog ? Math.pow(10, val) : val;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      const label = isDrawdown ? pct1(displayVal) : usd.format(displayVal);
      ctx.fillText(label, padL - 8, y + 4);
    }

    // Plot strategy lines
    ctx.lineWidth = 2;
    for (const { meta, pts } of seriesList) {
      ctx.strokeStyle = meta.color;
      ctx.setLineDash(meta.dash);
      ctx.beginPath();
      pts.forEach((pt, i) => {
        const x = xOf(i);
        const y = yOf(pt.value);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // X-axis labels (5 evenly spaced)
    ctx.fillStyle = '#8fa1bc';
    ctx.font = '11px system-ui';
    const xTicks = Math.min(5, count);
    for (let i = 0; i < xTicks; i++) {
      const idx = Math.round((i / (xTicks - 1)) * (count - 1));
      const x = xOf(idx);
      ctx.textAlign = i === 0 ? 'left' : i === xTicks - 1 ? 'right' : 'center';
      ctx.fillText(dates[idx], x, h - 8);
    }

    // Hover crosshair + dots
    if (this.hoverIndex !== null && this.hoverIndex >= 0 && this.hoverIndex < count) {
      const hx = xOf(this.hoverIndex);
      ctx.strokeStyle = 'rgba(232, 238, 248, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      for (const { meta, pts } of seriesList) {
        const pt = pts[this.hoverIndex];
        if (!pt) continue;
        ctx.fillStyle = meta.color;
        ctx.beginPath();
        ctx.arc(hx, yOf(pt.value), 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  updateTooltip(idx, rect) {
    const report = this.currentReport();
    const tooltip = this.root.querySelector('#bt-tooltip');
    if (!report || !tooltip) return;
    const visible = this.visibleStrategyKeys(report);
    const firstCurve = report.strategies[visible[0]]?.equity_curve;
    if (!firstCurve || !firstCurve[idx]) return;
    const day = firstCurve[idx].date;
    const foldIdx = (report.folds || []).findIndex(f => day >= f.test_start && day <= f.test_end);
    const isDrawdown = this.chartMode === 'drawdown';

    const lines = visible.map(key => {
      const meta = strategyMeta(key);
      const curve = report.strategies[key].equity_curve;
      const val = isDrawdown ? computeDrawdownSeries(curve)[idx].value : curve[idx].equity;
      const startEq = curve[0].equity;
      const ret = curve[idx].equity / startEq - 1;
      const text = isDrawdown
        ? `${pct2(val)} (${usd.format(curve[idx].equity)})`
        : `${usd.format(val)} (${ret >= 0 ? '+' : ''}${pct1(ret)})`;
      return `<div class="tt-row"><span class="dot" style="background:${meta.color}"></span><span>${meta.short}</span><strong>${text}</strong></div>`;
    }).join('');

    tooltip.innerHTML = `<div class="tt-date">${day}${foldIdx >= 0 ? ` · Fold ${foldIdx + 1}` : ''}</div>${lines}`;
    tooltip.hidden = false;

    const { padL, plotW, count } = this._chartGeom;
    const x = padL + (idx / (count - 1)) * plotW;
    const tipW = tooltip.offsetWidth || 210;
    const left = x + tipW + 18 > rect.width ? Math.max(8, x - tipW - 14) : x + 14;
    tooltip.style.left = `${left}px`;
    tooltip.style.top = '14px';
  }

  drawFoldChart() {
    const report = this.currentReport();
    const canvas = this.root.querySelector('#bt-fold-chart');
    if (!report || !canvas) return;
    const ratio = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = w * ratio;
    canvas.height = h * ratio;
    const ctx = canvas.getContext('2d');
    ctx.scale(ratio, ratio);
    ctx.clearRect(0, 0, w, h);

    const folds = report.folds || [];
    const keys = this.visibleStrategyKeys(report);
    if (!folds.length || !keys.length) return;

    const padL = 50;
    const padR = 12;
    const padT = 14;
    const padB = 26;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const isPct = this.foldMetric !== 'sharpe_zero_rf';

    const vals = [];
    for (const fold of folds) {
      for (const k of keys) {
        const v = fold.results?.[k]?.[this.foldMetric];
        if (Number.isFinite(v)) vals.push(v);
      }
    }
    if (!vals.length) return;
    let lo = Math.min(0, ...vals);
    let hi = Math.max(0, ...vals);
    if (hi === lo) hi = lo + 1;
    const span = hi - lo;
    lo -= span * 0.08;
    hi += span * 0.08;

    const yOf = v => padT + ((hi - v) / (hi - lo)) * plotH;
    const zeroY = yOf(0);

    // Gridlines
    ctx.strokeStyle = '#253247';
    ctx.fillStyle = '#8fa1bc';
    ctx.font = '11px system-ui';
    ctx.textAlign = 'right';
    for (let i = 0; i <= 4; i++) {
      const frac = i / 4;
      const y = padT + frac * plotH;
      const val = hi - frac * (hi - lo);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.fillText(isPct ? pct1(val) : num2(val), padL - 6, y + 4);
    }

    // Zero baseline
    ctx.strokeStyle = '#4a5c78';
    ctx.beginPath();
    ctx.moveTo(padL, zeroY);
    ctx.lineTo(padL + plotW, zeroY);
    ctx.stroke();

    const groupW = plotW / folds.length;
    const barGap = 2;
    const usableW = Math.max(8, groupW * 0.78);
    const barW = Math.max(3, (usableW - barGap * (keys.length - 1)) / keys.length);

    folds.forEach((fold, fi) => {
      const groupX = padL + fi * groupW + (groupW - usableW) / 2;
      keys.forEach((k, ki) => {
        const v = fold.results?.[k]?.[this.foldMetric];
        if (!Number.isFinite(v)) return;
        const bx = groupX + ki * (barW + barGap);
        const by = yOf(v);
        const top = Math.min(zeroY, by);
        const barH = Math.max(1.5, Math.abs(by - zeroY));
        ctx.fillStyle = strategyMeta(k).color;
        ctx.fillRect(bx, top, barW, barH);
      });
      ctx.fillStyle = fi === this.selectedFold ? '#9ef0d4' : '#8fa1bc';
      ctx.textAlign = 'center';
      ctx.fillText(`F${fi + 1}`, padL + (fi + 0.5) * groupW, h - 8);
    });
  }
}
