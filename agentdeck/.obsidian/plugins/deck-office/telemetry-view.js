'use strict';

const { AGENTS, element, button } = require('./workbench.js');
const TYPE = 'agentdeck-telemetry';
const LEGACY_TYPES = ['agentdeck-telemetry-trend', 'agentdeck-telemetry-models'];
const WINDOWS = [7, 14, 30];
const DAY = 86400000;
const CHART_HEIGHT = 135;
const TOP_MODELS = 5;
let detailId = 0;
const COPY = {
  zh: {
    title: '遥测', open: '打开遥测', projects: '全部项目', window: '时间范围', models: '模型分布',
    calls: '调用', volume: '调用量', first: '首通得分', shortFirst: '得分', cache: '缓存占比', complete: '完成率', callsSuffix: ' 次',
    expand: (n) => '展开其余 ' + n + ' 项', collapse: '收起其余模型',
    empty: '此范围内没有遥测数据', unknown: '未知模型', chart: '每日调用量与首通得分，使用方向键查看日期',
    input: '输入', output: '输出',
  },
  en: {
    title: 'Telemetry', open: 'Open telemetry', projects: 'All projects', window: 'Time range', models: 'Model mix',
    calls: 'Calls', volume: 'Calls', first: 'First-pass score', shortFirst: 'Pass', cache: 'Cache', complete: 'Completion', callsSuffix: '',
    expand: (n) => 'Show ' + n + ' more', collapse: 'Show fewer models',
    empty: 'No telemetry in this range', unknown: 'Unknown model', chart: 'Daily calls and first-pass score. Use arrow keys to explore days.',
    input: 'Input', output: 'Output',
  },
};

const rate = (numerator, denominator) => denominator > 0 ? Math.round(numerator / denominator * 100) : null;
const percent = (value) => value === null ? '—' : value + '%';
const metrics = () => ({ calls: 0, completed: 0, first: 0, observed: 0, input: 0, cacheInput: 0, cacheSamples: 0, cached: 0, output: 0, outputs: 0 });
const dayKey = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);

function addRun(total, run) {
  total.calls++;
  total.completed += Number(Boolean(run.ok));
  total.first += run.firstPassNumerator ?? run.firstPassScore ?? Number(run.firstPass === true);
  total.observed += run.firstPassDenominator ?? Number(typeof run.firstPassScore === 'number' || typeof run.firstPass === 'boolean');
  if (run.inputTokens > 0) {
    total.input += run.inputTokens;
    if (Number.isFinite(run.cachedTokens) && run.cachedTokens >= 0 && run.cachedTokens <= run.inputTokens) {
      total.cacheInput += run.inputTokens;
      total.cached += run.cachedTokens;
      total.cacheSamples++;
    }
  }
  if (Number.isFinite(run.outputTokens)) {
    total.output += run.outputTokens;
    total.outputs++;
  }
}

function aggregateTelemetry(runs, project, days, now) {
  const dateKeys = Array.from({ length: days }, (_, index) => dayKey(now - (days - index - 1) * DAY));
  const totals = metrics();
  const dates = new Map(dateKeys.map((day) => [day, { day, ...metrics() }]));
  const models = new Map();
  for (const run of runs) {
    const day = dates.get(run.day);
    if (!day || (project && run.project !== project)) continue;
    addRun(totals, run);
    addRun(day, run);
    const name = run.model || 'unknown';
    const key = run.agent + '\0' + (run.modelKey || name.toLowerCase().replace(/[\s_-]+/g, '-'));
    if (!models.has(key)) models.set(key, { agent: run.agent, name, ...metrics() });
    const model = models.get(key);
    // Keep readable display labels when both a slug and a display name were recorded.
    if (name.includes(' ') && !model.name.includes(' ')) model.name = name;
    addRun(model, run);
  }
  return {
    totals, series: [...dates.values()],
    projects: [...new Set(runs.map((run) => run.project).filter(Boolean))].sort(),
    models: [...models.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name) ||
      String(a.agent).localeCompare(String(b.agent))),
  };
}

function svgElement(parent, tag, attrs) {
  const child = parent.ownerDocument.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) child.setAttribute(key, String(value));
  parent.appendChild(child);
  return child;
}

function renderTrend(parent, series, copy, lang) {
  const readout = element(parent, 'div', 'ad-tel-readout');
  const plot = element(parent, 'div', 'ad-tel-plot');
  plot.tabIndex = 0;
  plot.setAttribute('role', 'group');
  plot.setAttribute('aria-label', copy.chart);
  const svg = svgElement(plot, 'svg', { height: CHART_HEIGHT, 'aria-hidden': true });
  const announcement = element(parent, 'span', 'ad-tel-announcement');
  announcement.setAttribute('aria-live', 'polite');
  const number = new Intl.NumberFormat(lang, { maximumFractionDigits: 2 });
  let width = 0;
  let height = 0;
  let xStart = 25;
  let step = 0;
  let active = -1;
  let highlight = null;
  let dot = null;
  let bars = [];
  let points = [];

  const updateReadout = (index, announce = false) => {
    if (bars[active]) bars[active].classList.remove('is-active');
    active = index;
    readout.replaceChildren();
    const row = series[index];
    if (!row) {
      readout.removeAttribute('title');
      for (const [kind, label] of [['volume', copy.volume], ['rate', copy.first]]) {
        const item = element(readout, 'span', 'ad-tel-legend-item');
        element(item, 'span', 'ad-tel-legend-' + kind);
        element(item, 'span', '', label);
      }
      highlight?.setAttribute('visibility', 'hidden');
      dot?.setAttribute('visibility', 'hidden');
      return;
    }
    const fraction = row.observed ? ' (' + number.format(row.first) + '/' + row.observed + ')' : '';
    const calls = copy.calls + ' ' + number.format(row.calls) + ' · ';
    const leading = row.day.slice(5) + ' · ' + calls;
    const missing = !row.calls ? (lang === 'en' ? 'No calls' : '无调用') : (lang === 'en' ? 'Not scored' : '暂无评分');
    const trailing = row.observed ? ' ' + percent(rate(row.first, row.observed)) : missing;
    const text = row.observed ? leading + copy.first + trailing + fraction : row.day + ' · ' + (row.calls ? calls : '') + missing;
    const visible = element(readout, 'span', 'ad-tel-reading');
    visible.append(row.calls ? leading : row.day.slice(5) + ' · ');
    if (row.observed) {
      element(visible, 'span', 'ad-tel-full-label', copy.first);
      element(visible, 'span', 'ad-tel-short-label', copy.shortFirst);
    }
    visible.append(trailing);
    readout.title = text;
    if (announce) announcement.textContent = text;
    bars[index]?.classList.add('is-active');
    if (!highlight) return;
    const x = xStart + (index + 0.5) * step;
    highlight.setAttribute('x1', x);
    highlight.setAttribute('x2', x);
    highlight.setAttribute('visibility', 'visible');
    const point = points[index];
    dot.setAttribute('visibility', point ? 'visible' : 'hidden');
    if (point) {
      dot.setAttribute('cx', point.x);
      dot.setAttribute('cy', point.y);
    }
  };

  const draw = (nextWidth, nextHeight) => {
    if (nextWidth <= 0 || nextHeight <= 0 || (width === nextWidth && height === nextHeight)) return;
    width = nextWidth;
    height = nextHeight;
    svg.replaceChildren();
    svg.setAttribute('width', width);
    svg.setAttribute('height', height);
    const top = 11, bottom = height - 23, right = Math.max(60, width - 35);
    const highest = Math.max(1, ...series.map((row) => row.calls));
    const magnitude = 10 ** Math.floor(Math.log10(highest));
    const maxCalls = Math.ceil(highest / magnitude) * magnitude;
    const callLabel = new Intl.NumberFormat(lang, { notation: 'compact' });
    xStart = maxCalls >= 10000 ? 35 : 25;
    step = (right - xStart) / series.length;
    for (const share of [1, 0.5, 0]) {
      const y = bottom - (bottom - top) * share;
      svgElement(svg, 'line', { x1: xStart, x2: right, y1: y, y2: y, class: 'ad-tel-grid' });
      if (share !== 0.5) {
        svgElement(svg, 'text', { class: 'ad-tel-volume-axis', x: xStart - 4, y: y + 3, 'text-anchor': 'end' })
          .textContent = callLabel.format(maxCalls * share);
        svgElement(svg, 'text', { class: 'ad-tel-score-axis', x: right + 3, y: y + 3 })
          .textContent = Math.round(share * 100) + '%';
      }
    }
    points = series.map((row, index) => row.observed ? {
      x: xStart + (index + 0.5) * step, y: bottom - row.first / row.observed * (bottom - top),
    } : null);
    bars = series.map((row, index) => {
      if (!row.calls) return null;
      const barWidth = Math.min(24, step * 0.68);
      const height = Math.max(1, row.calls / maxCalls * (bottom - top));
      return svgElement(svg, 'rect', { class: 'ad-tel-bar', x: xStart + (index + 0.5) * step - barWidth / 2,
        y: bottom - height, width: barWidth, height, rx: Math.min(barWidth / 2, 2) });
    });
    let line = '';
    points.forEach((point, index) => {
      if (point) line += (points[index - 1] ? ' L' : ' M') + point.x + ',' + point.y;
    });
    if (line) {
      svgElement(svg, 'path', { class: 'ad-tel-rate-line', d: line.trim() });
      for (const point of points) {
        if (point) svgElement(svg, 'circle', { class: 'ad-tel-rate-point', cx: point.x, cy: point.y, r: series.length <= 14 ? 2.5 : 1.7 });
      }
    }
    const interval = Math.ceil(45 / step);
    series.forEach((day, index) => {
      if (index !== series.length - 1 && (series.length - 1 - index) % interval !== 0) return;
      svgElement(svg, 'text', { x: xStart + (index + 0.5) * step, y: bottom + 16, 'text-anchor': 'middle' })
        .textContent = day.day.slice(5);
    });
    highlight = svgElement(svg, 'line', { y1: top, y2: bottom, class: 'ad-tel-guide' });
    dot = svgElement(svg, 'circle', { class: 'ad-tel-hover-point', r: 3.25 });
    updateReadout(active);
  };

  updateReadout(-1);
  const Observer = parent.ownerDocument.defaultView.ResizeObserver;
  const observer = new Observer(([entry]) => {
    draw(Math.round(entry.contentRect.width), Math.round(entry.contentRect.height));
  });
  observer.observe(plot);
  draw(plot.clientWidth, plot.clientHeight);
  plot.addEventListener('pointermove', (event) => {
    if (!step) return;
    const x = event.clientX - plot.getBoundingClientRect().left;
    const index = Math.max(0, Math.min(series.length - 1, Math.floor((x - xStart) / step)));
    if (index !== active) updateReadout(index);
  });
  plot.addEventListener('pointerleave', () => updateReadout(-1));
  plot.addEventListener('blur', () => updateReadout(-1));
  plot.addEventListener('keydown', (event) => {
    const dates = { Home: 0, End: series.length - 1, ArrowLeft: Math.max(0, active - 1),
      ArrowRight: Math.min(series.length - 1, active + 1) };
    if (!Object.hasOwn(dates, event.key)) return;
    event.preventDefault();
    updateReadout(dates[event.key], true);
  });
  return () => observer.disconnect();
}

function createModelDetails(root) {
  const doc = root.ownerDocument;
  let active;
  let popup;
  const hide = () => {
    popup?.remove();
    popup = null;
    active = null;
  };
  const show = (row, label, metrics) => {
    if (active === row) return;
    hide();
    active = row;
    popup = element(doc.body, 'div', 'ad-tel-model-detail');
    popup.setAttribute('aria-hidden', 'true');
    element(popup, 'strong', '', label);
    const grid = element(popup, 'dl', '');
    for (const [name, value] of metrics) {
      element(grid, 'dt', '', name);
      element(grid, 'dd', '', value);
    }

    const gap = 8;
    const pane = root.getBoundingClientRect();
    const anchor = row.getBoundingClientRect();
    const { width, height } = popup.getBoundingClientRect();
    const { innerWidth, innerHeight } = doc.defaultView;
    const right = pane.right + gap;
    const left = pane.left - width - gap;
    const beside = right + width <= innerWidth - gap || left >= gap;
    const x = right + width <= innerWidth - gap ? right : left >= gap ? left : anchor.left;
    const y = beside ? anchor.top + (anchor.height - height) / 2
      : anchor.top - height >= gap ? anchor.top - height - gap : anchor.bottom + gap;
    popup.style.left = Math.max(gap, Math.min(x, innerWidth - width - gap)) + 'px';
    popup.style.top = Math.max(gap, Math.min(y, innerHeight - height - gap)) + 'px';
  };
  const dismissOnEscape = (event) => { if (event.key === 'Escape') hide(); };
  root.addEventListener('scroll', hide);
  root.addEventListener('keydown', dismissOnEscape);
  doc.defaultView.addEventListener('resize', hide);
  return {
    bind(row, label, metrics) {
      const description = element(row, 'span', 'ad-tel-announcement',
        metrics.map(([name, value]) => name + ' ' + value).join(' · '));
      description.id = 'ad-tel-model-detail-' + ++detailId;
      row.setAttribute('aria-describedby', description.id);
      row.addEventListener('pointerenter', () => show(row, label, metrics));
      row.addEventListener('pointerleave', () => {
        if (active === row && doc.activeElement !== row) hide();
      });
      row.addEventListener('focus', () => show(row, label, metrics));
      row.addEventListener('blur', () => { if (active === row) hide(); });
    },
    close() {
      hide();
      root.removeEventListener('scroll', hide);
      root.removeEventListener('keydown', dismissOnEscape);
      doc.defaultView.removeEventListener('resize', hide);
    },
  };
}

function renderModels(root, parent, data, copy, lang, expanded, toggle) {
  element(parent, 'h3', 'ad-tel-model-heading', copy.models);
  if (!data.models.length) {
    element(parent, 'p', 'ad-tel-empty', copy.empty);
    return;
  }
  const list = element(parent, 'ul', 'ad-tel-models');
  const details = createModelDetails(root);
  const num = new Intl.NumberFormat(lang, { maximumFractionDigits: 2 });
  for (const model of data.models.slice(0, expanded ? undefined : TOP_MODELS)) {
    const row = element(list, 'li', 'ad-tel-model');
    row.tabIndex = 0;
    const main = element(row, 'div', 'ad-tel-model-main');
    const badge = model.agent && (AGENTS[model.agent] || model.agent.slice(0, 3).toUpperCase()) || '—';
    element(main, 'span', 'ad-tel-agent', badge);
    const name = model.name === 'unknown' ? copy.unknown : model.name;
    element(main, 'span', 'ad-tel-model-name', name);
    element(main, 'span', 'ad-tel-model-calls', num.format(model.calls) + copy.callsSuffix);
    const first = rate(model.first, model.observed);
    const pass = element(main, 'span', 'ad-tel-model-rate', percent(first));
    pass.dataset.rate = first === null ? 'unknown' : first >= 70 ? 'good' : first >= 40 ? 'fair' : 'low';
    const track = element(row, 'div', 'ad-tel-model-track');
    const bar = element(track, 'div', 'ad-tel-model-fill');
    bar.style.width = model.calls / data.totals.calls * 100 + '%';
    details.bind(row, name, [
      [copy.first, model.observed ? num.format(model.first) + '/' + model.observed : '—'],
      [copy.complete, percent(rate(model.completed, model.calls)) + ' (' + model.completed + '/' + model.calls + ')'],
      [copy.cache, percent(rate(model.cached, model.cacheInput)) + (model.cacheSamples ? ' (' + model.cacheSamples + '/' + model.calls + ')' : '')],
      [copy.input + ' Token', model.input ? num.format(model.input) : '—'],
      [copy.output + ' Token', model.outputs ? num.format(model.output) : '—'],
    ]);
  }
  const longTail = data.models.length - TOP_MODELS;
  if (longTail > 0) {
    const control = button(parent, 'ad-tel-toggle', expanded ? copy.collapse : copy.expand(longTail), toggle, 'more');
    control.setAttribute('aria-expanded', String(expanded));
  }
  return details.close;
}

function createTelemetryView(ItemView, Menu) {
  return class TelemetryView extends ItemView {
    constructor(leaf, plugin, viewType = TYPE) {
      super(leaf);
      this.plugin = plugin;
      this.viewType = viewType;
      this.days = 7;
      this.project = '';
      this.expanded = false;
    }

    getViewType() { return this.viewType; }
    getDisplayText() { return (COPY[this.plugin.lang] || COPY.zh).title; }
    getIcon() { return 'chart-no-axes-combined'; }
    getState() { return { project: this.project, days: this.days }; }

    async setState(state, result) {
      this.project = typeof state?.project === 'string' && state.project !== 'all' ? state.project : '';
      this.days = WINDOWS.includes(state?.days) ? state.days : 7;
      await super.setState(state, result);
      if (this.latest) this.render();
    }

    async onOpen() {
      this.containerEl.classList.add('ad-telemetry-host');
      this.contentEl.classList.add('ad-telemetry');
      this.signature = '';
      this.unsub = this.plugin.subscribe((snapshot) => {
        this.latest = snapshot;
        this.render();
      });
    }

    render() {
      const lang = this.latest.lang || this.plugin.lang;
      const copy = COPY[lang] || COPY.zh;
      const runs = this.latest.telemetry?.runs || [];
      const now = Date.now();
      const data = aggregateTelemetry(runs, this.project, this.days, now);
      const signature = JSON.stringify([lang, this.project, this.days, this.expanded, data]);
      if (this.signature === signature) return;
      this.signature = signature;
      this.stopTrend?.();
      this.stopModels?.();
      this.projectMenu?.hide();
      const root = this.contentEl;
      const focused = root.contains(root.ownerDocument.activeElement)
        ? root.ownerDocument.activeElement.dataset.adFocus : '';
      root.replaceChildren();
      const controls = element(root, 'div', 'ad-tel-controls');
      const projectChoices = ['', ...new Set([...data.projects, ...(this.project ? [this.project] : [])])];
      const openProjects = () => {
        if (this.projectMenu) return;
        const menu = new Menu().setUseNativeMenu(false);
        this.projectMenu = menu;
        for (const project of projectChoices) {
          menu.addItem((item) => item.setTitle(project || copy.projects).setChecked(project === this.project).onClick((event) => {
            this.project = project;
            this.expanded = false;
            this.plugin.app.workspace.requestSaveLayout();
            this.render();
            if (event.type === 'keydown') root.querySelector('.ad-tel-project')?.focus();
          }));
        }
        select.setAttribute('aria-expanded', 'true');
        menu.onHide(() => {
          this.projectMenu = null;
          select.setAttribute('aria-expanded', 'false');
        });
        const { left, bottom } = select.getBoundingClientRect();
        menu.showAtPosition({ x: left, y: bottom + 4 }, select.ownerDocument);
      };
      const select = button(controls, 'ad-tel-project', undefined, openProjects, 'project');
      element(select, 'span', 'ad-tel-project-name', this.project || copy.projects);
      element(select, 'span', 'ad-tel-project-chevron').setAttribute('aria-hidden', 'true');
      select.setAttribute('aria-haspopup', 'menu');
      select.setAttribute('aria-expanded', 'false');
      select.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowDown') return;
        event.preventDefault();
        openProjects();
      });
      const windows = element(controls, 'div', 'ad-tel-windows');
      windows.setAttribute('role', 'group');
      windows.setAttribute('aria-label', copy.window);
      for (const days of WINDOWS) {
        const control = button(windows, 'ad-tel-window', days + 'd', () => {
          this.days = days;
          this.expanded = false;
          this.plugin.app.workspace.requestSaveLayout();
          this.render();
        }, 'days:' + days);
        control.setAttribute('aria-pressed', String(this.days === days));
      }
      const { totals } = data;
      const kpis = element(root, 'dl', 'ad-tel-kpis');
      const coverage = percent(rate(totals.observed, totals.calls));
      const scoreHint = !totals.calls ? (lang === 'en' ? 'No calls in this range' : '此范围内没有调用') : lang === 'en'
        ? totals.observed + ' of ' + totals.calls + ' calls scored (' + coverage + '). Pass or closure earns 1 / attempts, failure or cancellation earns 0. Unscored calls excluded.'
        : totals.calls + ' 次调用中有 ' + totals.observed + ' 条评分（' + coverage + '）。通过或结案得 1 ÷ 尝试次数，失败或取消得 0。未评分不计入均值。';
      const en = lang === 'en';
      const fmt = new Intl.NumberFormat(lang);
      const cacheHint = (en ? 'Calls with cache data ' : '缓存记录 ') + totals.cacheSamples + '/' + totals.calls +
        (totals.cacheInput ? ' · ' + (en ? 'Cached / input ' : '缓存 / 输入 ') + fmt.format(totals.cached) + ' / ' + fmt.format(totals.cacheInput) + ' Token' : '');
      const completion = (en ? 'Completed ' : '完成 ') + totals.completed + '/' + totals.calls + ' · ' + percent(rate(totals.completed, totals.calls));
      for (const [label, value, hint] of [
        [copy.calls, fmt.format(totals.calls), totals.calls ? completion : copy.empty],
        [copy.first, percent(rate(totals.first, totals.observed)), scoreHint],
        [copy.cache, percent(rate(totals.cached, totals.cacheInput)), cacheHint],
      ]) {
        const item = element(kpis, 'div', '');
        element(item, 'dt', '', label);
        element(item, 'dd', '', value);
        if (hint) {
          item.tabIndex = 0;
          item.dataset.adFocus = 'metric:' + label;
          item.setAttribute('aria-label', label + ' ' + value + '. ' + hint);
          element(item, 'span', 'ad-tel-hint', hint);
        }
      }
      if (totals.calls) element(root, 'div', 'ad-tel-coverage', completion + ' · ' +
        (en ? 'Scored ' : '已评分 ') + totals.observed);
      const trend = element(root, 'section', 'ad-tel-trend');
      this.stopTrend = renderTrend(trend, data.series, copy, lang);
      const models = element(root, 'section', 'ad-tel-model-section');
      this.stopModels = renderModels(root, models, data, copy, lang, this.expanded, () => {
        this.expanded = !this.expanded;
        this.render();
      });
      if (focused) [...root.querySelectorAll('[data-ad-focus]')]
        .find((control) => control.dataset.adFocus === focused)?.focus({ preventScroll: true });
    }

    async onClose() {
      this.unsub?.();
      this.stopTrend?.();
      this.stopModels?.();
      this.projectMenu?.hide();
      this.latest = null;
      this.contentEl.replaceChildren();
      this.containerEl.classList.remove('ad-telemetry-host');
      this.contentEl.classList.remove('ad-telemetry');
    }
  };
}

module.exports = { TYPE, LEGACY_TYPES, COPY, aggregateTelemetry, createTelemetryView };
