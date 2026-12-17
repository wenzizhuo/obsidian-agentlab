'use strict';

const {
  collectGraphItems, readGraphDatabaseLinks, readGraphTheme, makeEl, clamp, withAlpha, paintGraphGlow,
  circleOverlapsRect, graphLabelOverlaps
} = require('./graph-view.js');
const { LOCAL_CONTEXT_ALPHA, LOCAL_MIN_ZOOM, LOCAL_FRAME_PADDING } = require('./graph-layout.js');

const AGENTDECK_LOCAL_GRAPH_TYPE = 'agentdeck-local-graph';
const TRANSITION_MS = 290;
const LABEL_LIMIT = 5;

function localScreenRadius(node, zoom, focused, overview) {
  const worldRadius = node.r * zoom;
  if (overview) return clamp(worldRadius, 0.85, node.kind === 'project_hub' ? 8.5 : node.branch ? 4.4 : 2.35);
  const radius = Math.pow(worldRadius, 0.86);
  return focused ? clamp(radius, 3.6, 7.4) : clamp(radius, 1.05, 11);
}

function separateOverviewStars(positions) {
  const stars = Object.values(positions);
  const hubFirst = (point) => Number(point.node.kind === 'project_hub');
  stars.sort((a, b) => hubFirst(b) - hubFirst(a) || b.rPx - a.rPx || a.node.rank - b.node.rank);
  const visible = Object.create(null);
  const grid = new Map();
  // The largest two stars fit within one cell plus the minimum screen gap.
  const cellSize = 18;
  const gap = 0.65;
  for (const point of stars) {
    const { node, sx, sy, rPx } = point;
    const x = Math.floor(sx / cellSize);
    const y = Math.floor(sy / cellSize);
    const collides = (other) => Math.hypot(sx - other.sx, sy - other.sy) < rPx + other.rPx + gap;
    let overlaps = false;
    for (let dx = -1; dx <= 1 && !overlaps; dx++) {
      for (let dy = -1; dy <= 1 && !overlaps; dy++) {
        overlaps = grid.get((x + dx) + ',' + (y + dy))?.some(collides);
      }
    }
    if (overlaps && node.kind !== 'project_hub') continue;
    const key = x + ',' + y;
    const cell = grid.get(key) || [];
    cell.push(point);
    grid.set(key, cell);
    visible[node.id] = point;
  }
  return visible;
}

function layoutLocalLabels(ctx, positions, { width, height, avoid, overview, anchorIds = [], fallbackIds = [], hoveredId }, font) {
  const circles = Object.values(positions).filter(({ sx, sy, rPx, opacity }) =>
    opacity > 0.14 && sx + rPx > 0 && sy + rPx > 0 && sx - rPx < width && sy - rPx < height);
  const visible = new Set(circles.map(({ node }) => node.id));
  const hubs = overview ? circles.filter(({ node }) => node.kind === 'project_hub')
    .sort((a, b) => b.node.weight - a.node.weight) : [];
  const anchors = new Set([hoveredId, ...anchorIds]);
  const ids = overview ? hubs.map(({ node }) => node.id) : [...new Set([...anchors, ...fallbackIds])];
  const obstacles = overview ? circles : circles.filter((star) => star.opacity >= 0.42 && star.rPx >= 2);
  const labels = [];
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const inset = LOCAL_FRAME_PADDING;
  for (const id of ids) {
    if (!visible.has(id) || (!overview && !anchors.has(id) && labels.length >= 3)) continue;
    const point = positions[id];
    const { node, sx, sy, rPx, focal, hovered } = point;
    const size = focal || hovered || node.kind === 'project_hub' ? 11 : 10.5;
    const cssFont = (focal || node.kind === 'project_hub' ? 500 : 400) + ' ' + size + 'px ' + font;
    ctx.font = cssFont;
    const text = hovered ? node.label : node.code || node.label;
    if (!text) continue;
    for (const candidate of new Set([text, node.code].filter(Boolean))) {
      const metrics = ctx.measureText(candidate);
      const overhang = Math.max(0, metrics.actualBoundingBoxLeft || 0);
      const w = overhang + Math.max(metrics.width, metrics.actualBoundingBoxRight || 0) + 4;
      const ascent = Math.max(size - 1, metrics.actualBoundingBoxAscent || 0);
      const h = ascent + Math.max(2, metrics.actualBoundingBoxDescent || 0) + 2;
      if (w > width - 2 * inset) continue;
      const gap = rPx + (focal ? 6 : 4);
      const center = clamp(sx - w / 2, inset, width - inset - w);
      const placements = [
        [center, sy + gap], [center, sy - gap - h],
        [sx + gap, sy - h / 2], [sx - gap - w, sy - h / 2]
      ];
      if (overview) placements.push([center, sy + gap + 8], [center, sy - gap - h - 8]);
      const fits = ([left, top], occupied) => {
        const rect = { left, top, right: left + w, bottom: top + h };
        return left >= inset && top >= inset && rect.right <= width - inset && rect.bottom <= height - inset &&
          !graphLabelOverlaps(rect, avoid, 3, 3) && !graphLabelOverlaps(rect, labels, 3, 3) &&
          !occupied.some((star) => star !== point && circleOverlapsRect(star, rect));
      };
      const slot = placements.find((pos) => fits(pos, obstacles)) ||
        (overview && placements.find((pos) => fits(pos, hubs))) ||
        (focal && placements.find((pos) => fits(pos, obstacles.filter((star) => anchors.has(star.node.id)))));
      if (!slot) continue;
      const [left, top] = slot;
      labels.push({ left, top, right: left + w, bottom: top + h, x: left + 2 + overhang,
        baseline: top + 1 + ascent, text: candidate, cssFont, point });
      break;
    }
    if (!overview && labels.length >= LABEL_LIMIT + Number(Boolean(hoveredId))) break;
  }
  return labels;
}

function localEdgeVisible(edge, focusId, hoveredId) {
  return !edge.relation || edge.relation === 'reference' ||
    [edge.source, edge.target].some((id) => id === focusId || id === hoveredId);
}

function graphEdges(layout) {
  return layout.edges || [...layout.primaryEdges, ...layout.lateralEdges, ...layout.referenceEdges];
}

function blendEdges(previous, next, progress) {
  const key = ({ source, target, relation }) => JSON.stringify([source, target, relation]);
  const edges = new Map(graphEdges(previous).map((edge) =>
    [key(edge), { ...edge, opacity: (edge.opacity ?? 1) * (1 - progress) }]));
  for (const edge of graphEdges(next)) {
    const id = key(edge);
    edges.set(id, { ...edge, opacity: progress + (edges.get(id)?.opacity || 0) });
  }
  return [...edges.values()];
}

function createLocalGraphViewClass({ ItemView, TFile, setIcon, Notice, layoutEngine }) {
  return class AgentDeckLocalGraphView extends ItemView {
    constructor(leaf, plugin) {
      super(leaf);
      this.plugin = plugin;
      this.lang = plugin.lang === 'en' ? 'en' : 'zh';
      this.strings = plugin.UI[this.lang].localGraph;
      this.camera = { x: 0, y: 0, zoom: 1 };
      this.sourcePath = '';
      this.listOpen = false;
      this.visible = true;
      this.dirty = true;
    }

    getViewType() { return AGENTDECK_LOCAL_GRAPH_TYPE; }
    getDisplayText() { return this.strings.title; }
    getIcon() { return 'network'; }
    getState() { return { listOpen: this.listOpen }; }

    async setState(state, result) {
      this.listOpen = state?.listOpen === true;
      this.updatePanel();
      await super.setState?.(state, result);
    }

    async onOpen() {
      const root = this.contentEl;
      const doc = root.ownerDocument;
      this.win = doc.defaultView;
      this.visible = true;
      this.dirty = true;
      this.domEvents = new this.win.AbortController();
      this.motion = this.win.matchMedia('(prefers-reduced-motion: reduce)');
      root.replaceChildren();
      root.classList.add('ad-graph', 'ad-local-graph');
      this.containerEl.classList.add('ad-graph-host');

      this.stage = makeEl(doc, 'div', 'ad-graph-stage');
      this.canvas = makeEl(doc, 'canvas', 'ad-graph-canvas');
      this.canvas.tabIndex = 0;
      this.canvas.setAttribute('aria-label', this.strings.title);
      this.ctx = this.canvas.getContext('2d');
      this.empty = makeEl(doc, 'div', 'ad-graph-empty', this.strings.empty);
      this.list = makeEl(doc, 'div', 'ad-local-graph-list');
      this.list.setAttribute('role', 'region');
      this.list.setAttribute('aria-label', this.strings.index);
      this.list.tabIndex = 0;
      this.listSignature = null;
      this.readout = makeEl(doc, 'div', 'ad-local-graph-readout');
      this.readoutCode = makeEl(doc, 'button', 'ad-local-graph-code');
      this.readoutCode.type = 'button';
      this.readoutCode.dataset.action = 'copy';
      this.readoutTitle = makeEl(doc, 'span', 'ad-local-graph-readout-title');
      this.readoutStatus = makeEl(doc, 'span', 'ad-local-graph-readout-status');
      this.readout.append(this.readoutCode, this.readoutTitle, this.readoutStatus);
      this.controls = makeEl(doc, 'div', 'ad-graph-controls');
      const row = makeEl(doc, 'div', 'ad-graph-control-row');
      this.controls.appendChild(row);
      this.listButton = this.addButton(row, 'list', '≡', this.strings.showList, () => {
        this.listOpen = !this.listOpen;
        this.setHover(null, false);
        this.updatePanel();
        this.app.workspace.requestSaveLayout?.();
        this.draw();
      });
      this.fitButton = this.addButton(row, 'maximize', '⊡', this.strings.fit, () => this.fit(true));
      this.addButton(row, 'git-fork', '↗', this.strings.locate, () => this.locate());
      this.stage.append(this.canvas, this.empty, this.list, this.readout, this.controls);
      root.appendChild(this.stage);
      this.updatePanel();

      const listen = (target, event, fn, options) =>
        target.addEventListener(event, fn, { ...options, signal: this.domEvents.signal });
      listen(this.canvas, 'wheel', (event) => this.onWheel(event), { passive: false });
      listen(this.canvas, 'pointerdown', (event) => this.onPointerDown(event));
      listen(this.canvas, 'pointermove', (event) => this.onPointerMove(event));
      listen(this.canvas, 'pointerup', (event) => this.onPointerUp(event));
      listen(this.canvas, 'lostpointercapture', () => { this.drag = null; });
      listen(this.canvas, 'pointerleave', () => { if (!this.drag) this.scheduleHoverClear(); });
      listen(this.readout, 'pointerenter', () => this.win.clearTimeout(this.hoverTimer));
      listen(this.readout, 'pointerleave', () => this.scheduleHoverClear());
      listen(this.readout, 'focusin', () => this.win.clearTimeout(this.hoverTimer));
      listen(this.readout, 'focusout', () => this.scheduleHoverClear());
      listen(this.readout, 'click', (event) => this.activateIndexItem(event));
      listen(this.list, 'click', (event) => this.activateIndexItem(event));
      listen(this.canvas, 'keydown', (event) => {
        if (event.key === 'Enter') void this.openNode(this.hoveredId || this.layout?.focusId, event.ctrlKey || event.metaKey);
        if (event.key === 'Escape') this.setHover(null);
      });
      listen(doc, 'visibilitychange', () => this.updateVisibility());
      listen(this.motion, 'change', () => {
        if (this.motion.matches) this.finishTransition();
        this.draw();
      });
      this.registerEvent(this.app.workspace.on('file-open', (file) => this.setSource(file)));
      this.registerEvent(this.app.workspace.on('css-change', () => {
        this.theme = null;
        this.draw();
      }));
      const invalidate = () => this.scheduleRefresh();
      this.registerEvent(this.app.metadataCache.on('resolved', invalidate));
      for (const event of ['create', 'delete', 'rename']) this.registerEvent(this.app.vault.on(event, invalidate));
      this.unsubscribe = this.plugin.subscribe(invalidate);

      this.resizeObserver = new this.win.ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.stage);
      this.visibilityObserver = new this.win.IntersectionObserver(([entry]) => {
        this.visible = entry.isIntersecting;
        this.updateVisibility();
      });
      this.visibilityObserver.observe(this.stage);
      if (!this.source) {
        const workspace = this.app.workspace;
        this.setSource(workspace.getActiveFile() || workspace.getMostRecentLeaf(workspace.rootSplit)?.view?.file);
      }
      this.resize();
    }

    updatePanel() {
      if (!this.list) return;
      const available = Boolean(this.layout?.frameBounds) && this.layout.kind !== 'activity';
      const listVisible = available && this.listOpen;
      const changed = this.listVisible !== listVisible;
      this.listVisible = listVisible;
      this.list.hidden = !listVisible;
      this.canvas.hidden = listVisible;
      this.empty.hidden = listVisible || Boolean(this.layout?.frameBounds);
      this.listButton.hidden = !available;
      this.fitButton.disabled = listVisible;
      const label = listVisible ? this.strings.showGraph : this.strings.showList;
      this.listButton.setAttribute('aria-label', label);
      this.listButton.setAttribute('aria-pressed', String(listVisible));
      this.listButton.title = label;
      if (changed) {
        this.listButton.replaceChildren();
        setIcon(this.listButton, listVisible ? 'network' : 'list');
        if (!this.listButton.firstChild) this.listButton.textContent = listVisible ? '◇' : '≡';
      }
      if (listVisible) {
        this.renderList(this.layout.rows);
        this.finishTransition();
        this.stopFrame();
      }
      this.updateReadout();
    }

    renderList(rows) {
      const signature = JSON.stringify([this.sourcePath, rows]);
      if (signature === this.listSignature) return;
      this.listSignature = signature;
      const doc = this.list.ownerDocument;
      const active = this.list.contains(doc.activeElement) ? doc.activeElement : null;
      const activeId = active?.closest('[data-node]')?.dataset.node;
      const scrollTop = this.listSource === this.sourcePath ? this.list.scrollTop : 0;
      this.listSource = this.sourcePath;
      const fragment = doc.createDocumentFragment();
      let restoreFocus = null;
      for (const { id, code, title, rank, size, taskId } of rows) {
        const row = makeEl(doc, 'div', 'ad-local-graph-row');
        row.dataset.node = id;
        row.dataset.rank = rank;
        if (code) {
          const chip = makeEl(doc, 'button', 'ad-local-graph-code', code);
          this.configureCode(chip, code, taskId);
          row.appendChild(chip);
          if (id === activeId && active.dataset.action === 'copy') restoreFocus = chip;
        }
        const link = makeEl(doc, 'button', 'ad-local-graph-title', title || code);
        link.type = 'button';
        link.title = title || code;
        link.dataset.action = 'open';
        row.appendChild(link);
        if (size !== undefined) row.appendChild(makeEl(doc, 'span', 'ad-local-graph-size', '· ' + size));
        if (id === activeId && active.dataset.action === 'open') restoreFocus = link;
        fragment.appendChild(row);
      }
      if (!rows.length) fragment.appendChild(makeEl(doc, 'p', 'ad-local-graph-list-empty', this.strings.noRelations));
      this.list.replaceChildren(fragment);
      this.list.scrollTop = scrollTop;
      restoreFocus?.focus({ preventScroll: true });
    }

    configureCode(chip, code, taskId) {
      chip.type = 'button';
      chip.dataset.action = 'copy';
      chip.dataset.code = code;
      chip.dataset.taskId = taskId;
      chip.textContent = code;
      chip.title = code + ' · ' + this.strings.copyHint;
      chip.setAttribute('aria-label', chip.title);
    }

    updateReadout() {
      if (!this.readout) return;
      const hover = this.layout?.nodes[this.hoveredId];
      const node = hover || this.layout?.nodes[this.layout?.focusId];
      this.readout.hidden = this.listVisible || !node || this.layout?.kind === 'activity';
      if (!node || this.readout.hidden) return;
      const status = hover && (this.plugin.UI[this.lang].states[node.status] || this.strings.statuses[node.status] || node.status);
      const state = status ? '· ' + status : '';
      this.readoutCode.hidden = !node.code;
      this.readoutStatus.hidden = !state;
      if (this.readoutId === node.id && this.readoutTitle.textContent === node.title &&
          this.readoutStatus.textContent === state && (!node.code || this.readoutCode.dataset.taskId === node.taskId)) return;
      if (this.readoutId !== node.id) this.readoutCode.classList.remove('is-copied');
      this.readoutId = node.id;
      if (node.code) this.configureCode(this.readoutCode, node.code, node.taskId);
      this.readoutTitle.textContent = node.title;
      this.readoutTitle.title = node.title;
      this.readoutStatus.textContent = state;
      this.readoutStatus.title = status || '';
      if (!this.motion?.matches) this.readoutTitle.animate?.([{ opacity: 0.55 }, { opacity: 1 }], { duration: 135 });
    }

    activateIndexItem(event) {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      const { action, code, taskId } = button.dataset;
      if (action === 'copy') {
        event.preventDefault();
        event.stopPropagation();
        void this.copyReference(button, event.shiftKey ? taskId || code : code);
      } else {
        void this.openNode(button.closest('[data-node]')?.dataset.node, event.ctrlKey || event.metaKey);
      }
    }

    async copyReference(button, value) {
      const doc = button.ownerDocument;
      const { code, taskId } = button.dataset;
      let copied = false;
      try {
        await doc.defaultView.navigator.clipboard.writeText(value);
        copied = true;
      } catch {
        const previous = doc.activeElement;
        const buffer = makeEl(doc, 'textarea', 'ad-local-graph-copy-buffer');
        buffer.value = value;
        buffer.readOnly = true;
        buffer.tabIndex = -1;
        buffer.setAttribute('aria-hidden', 'true');
        doc.body.appendChild(buffer);
        try {
          buffer.select();
          copied = doc.execCommand('copy');
        } catch {
          // The clipboard can be unavailable in an unfocused window.
        } finally {
          buffer.remove();
          previous?.focus({ preventScroll: true });
        }
      }
      if (Notice) new Notice(copied ? this.strings.copied + ' ' + value : this.strings.copyFailed, 1800);
      if (copied && button.isConnected && button.dataset.code === code && button.dataset.taskId === taskId) {
        this.win.clearTimeout(this.copyTimer);
        this.copiedButton?.classList.remove('is-copied');
        this.copiedButton = button;
        button.classList.add('is-copied');
        this.copyTimer = this.win.setTimeout(() => button.classList.remove('is-copied'), 1200);
      }
    }

    addButton(row, icon, fallback, label, handler) {
      const button = makeEl(row.ownerDocument, 'button', 'ad-graph-btn ad-graph-fit-btn');
      button.type = 'button';
      try { setIcon(button, icon); } catch (err) { /* Use the text glyph on older Obsidian builds. */ }
      if (!button.firstChild) button.textContent = fallback;
      button.title = label;
      button.setAttribute('aria-label', label);
      button.addEventListener('click', handler, { signal: this.domEvents.signal });
      row.appendChild(button);
      return button;
    }

    setSource(file) {
      if (file?.extension !== 'md' || file.path === this.sourcePath) return;
      this.source = file;
      this.sourcePath = file.path;
      this.manuallyMoved = false;
      this.showSource(true);
    }

    isVisible() {
      return this.visible && !this.stage?.ownerDocument.hidden && this.width > 0 && this.height > 0;
    }

    updateVisibility() {
      if (!this.stage) return;
      if (this.visible && !this.stage.ownerDocument.hidden) this.resize();
      else {
        this.setHover(null, false);
        this.stopFrame();
        this.finishTransition();
      }
    }

    scheduleRefresh() {
      this.dirty = true;
      if (!this.isVisible() || this.refreshTimer) return;
      this.refreshTimer = this.win.setTimeout(() => {
        this.refreshTimer = 0;
        if (this.isVisible() && this.dirty) this.showSource(this.shownPath !== this.sourcePath);
      }, 200);
    }

    readDatabaseLinks() { return readGraphDatabaseLinks(this); }

    showSource(animate) {
      if (!this.isVisible()) return;
      if (this.source?.path) this.sourcePath = this.source.path;
      const projectPositions = this.plugin.settings?.graphProjectPositions;
      const positionsKey = JSON.stringify(projectPositions || {});
      if (this.dirty || !this.topology) {
        const items = collectGraphItems(this);
        this.topology = layoutEngine.buildGraphTopology(items, {
          preset: this.graphPreset, lang: this.lang, dbTasksByPath: this.dbTasksByPath, dbTasksById: this.dbTasksById
        });
        this.scene = null;
        this.dirty = false;
      }
      if (!this.scene || this.positionsKey !== positionsKey) {
        this.scene = layoutEngine.buildLocalScene(this.topology, projectPositions);
        this.positionsKey = positionsKey;
      }
      const now = this.win.performance.now();
      const last = this.layout;
      const previous = animate && last?.frameBounds && !this.motion.matches ? this.frameAt(now) : null;
      const layout = layoutEngine.computeLocalLayout(this.topology, this.sourcePath, {
        scene: this.scene, projectPositions, resolvedLinks: this.app.metadataCache.resolvedLinks,
        note: this.source?.stat && { path: this.source.path }
      });
      this.layout = layout;
      this.shownPath = this.sourcePath;
      this.empty.textContent = layout.kind === 'activity' ? this.strings.noProjects : this.strings.empty;
      this.setHover(animate ? null : this.hoveredId, false);
      this.updatePanel();
      if (previous && layout.frameBounds && !this.listVisible) {
        this.transition = { previous, from: this.camera, target: this.fittedCamera(), started: now };
      } else if (!last || animate || (!this.transition && !this.manuallyMoved)) {
        this.transition = null;
        this.camera = this.fittedCamera();
      }
      this.draw(now);
    }

    resize() {
      if (!this.canvas) return;
      const { width, height } = this.stage.getBoundingClientRect();
      const dpr = Math.min(3, this.win.devicePixelRatio || 1);
      const changed = this.width !== width || this.height !== height || this.dpr !== dpr;
      if (changed) {
        Object.assign(this, { width, height, dpr });
        this.canvas.width = Math.round(width * dpr);
        this.canvas.height = Math.round(height * dpr);
      }
      if (!this.isVisible()) return this.stopFrame();
      const sourceChanged = this.shownPath !== this.sourcePath;
      if (this.dirty || sourceChanged || !this.layout) this.showSource(sourceChanged);
      else if (changed) this.fit(false);
      else this.draw();
    }

    fittedCamera() { return layoutEngine.fitLocalCamera(this.layout, this.width, this.height); }

    fit(animate) {
      this.manuallyMoved = false;
      const target = this.fittedCamera();
      if (animate && this.layout?.frameBounds && !this.motion.matches && this.isVisible() && !this.listVisible) {
        const now = this.win.performance.now();
        this.transition = { previous: this.frameAt(now), from: this.camera, target, started: now };
      } else {
        this.transition = null;
        this.camera = target;
      }
      this.draw();
    }

    frameAt(now) {
      const transition = this.transition;
      if (!transition) return this.layout;
      const t = clamp((now - transition.started) / TRANSITION_MS, 0, 1);
      if (t === 1) {
        this.finishTransition();
        return this.layout;
      }
      const progress = t * t * (3 - 2 * t);
      const mix = (from, to) => from + (to - from) * progress;
      if (transition.target) {
        const { from, target } = transition;
        this.camera = { x: mix(from.x, target.x), y: mix(from.y, target.y), zoom: mix(from.zoom, target.zoom) };
      }
      const previous = transition.previous;
      const nodes = Object.create(null);
      for (const id of new Set([...Object.keys(previous.nodes), ...Object.keys(this.layout.nodes)])) {
        const from = previous.nodes[id];
        const to = this.layout.nodes[id];
        const depth = (node) => node?.depthAlpha ?? (node?.spotlight ? 1 : LOCAL_CONTEXT_ALPHA);
        // Only the camera and lighting move. Common stars keep the atlas position in both views.
        nodes[id] = {
          ...(to || from),
          alpha: mix(from ? from.alpha ?? 1 : 0, to ? to.alpha ?? 1 : 0),
          depthAlpha: mix(depth(from || to), depth(to || from))
        };
      }
      const merge = (name, key) => [...new Map([...previous[name], ...this.layout[name]].map((item) => [item[key], item])).values()];
      return { ...this.layout, nodes, edges: blendEdges(previous, this.layout, progress),
        galaxies: merge('galaxies', 'hubId'), subGalaxies: merge('subGalaxies', 'id') };
    }

    finishTransition() {
      if (this.transition?.target) this.camera = this.transition.target;
      this.transition = null;
    }

    queueFrame() {
      if (this.frame || !this.isVisible() || this.motion.matches || this.listVisible) return;
      this.frame = this.win.requestAnimationFrame((now) => {
        this.frame = 0;
        this.draw(now);
      });
    }

    stopFrame() {
      if (this.frame) this.win.cancelAnimationFrame(this.frame);
      this.frame = 0;
    }

    draw(now = this.win?.performance.now()) {
      const ctx = this.ctx;
      if (!ctx || !this.layout || !this.isVisible() || this.listVisible) return;
      const layout = this.frameAt(now);
      const theme = this.theme ||= readGraphTheme(this.contentEl);
      const { x, y, zoom } = this.camera;
      const { width, height } = this;
      const overview = layout.kind === 'activity';
      const pulse = this.motion.matches ? 0 : Math.sin(now * 0.00165);
      const projected = Object.create(null);
      for (const node of Object.values(layout.nodes)) {
        const alpha = node.alpha ?? 1;
        if (alpha < 0.02) continue;
        const focal = layout.focusId === node.id && node.kind === 'card';
        const hovered = this.hoveredId === node.id;
        const opacity = alpha * (hovered || focal ? 1 : node.depthAlpha ?? (node.spotlight ? 1 : LOCAL_CONTEXT_ALPHA));
        const rPx = localScreenRadius(node, zoom, focal, overview) * (focal ? 1 + 0.032 * pulse : 1);
        projected[node.id] = {
          node, sx: (node.x - x) * zoom + width / 2, sy: (node.y - y) * zoom + height / 2,
          rPx, focal, hovered, alpha, opacity
        };
      }
      const positions = overview ? separateOverviewStars(projected) : projected;
      const stageRect = this.stage.getBoundingClientRect();
      const avoid = [this.controls, this.readout].filter((element) => !element.hidden).map((element) => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return { left: left - stageRect.left, right: right - stageRect.left,
          top: top - stageRect.top, bottom: bottom - stageRect.top };
      });
      const labels = layoutLocalLabels(ctx, positions, {
        width, height, avoid, overview, anchorIds: layout.anchorIds, fallbackIds: layout.fallbackIds, hoveredId: this.hoveredId
      }, theme.font);
      if (overview) {
        for (const point of Object.values(positions)) {
          if (point.node.kind !== 'project_hub' && labels.some((label) => circleOverlapsRect(point, label))) {
            delete positions[point.node.id];
          }
        }
      }
      this.positions = positions;
      this.labels = labels;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.globalAlpha = 1;
      ctx.fillStyle = theme.bg;
      ctx.fillRect(0, 0, width, height);
      this.drawNebula(ctx, layout, positions, theme, zoom);
      this.drawEdges(ctx, positions, graphEdges(layout), layout.focusId, theme);
      for (const { node, sx, sy, rPx, opacity, focal, hovered } of Object.values(positions)) {
        if (sx + rPx * 3 < 0 || sy + rPx * 3 < 0 || sx - rPx * 3 > width || sy - rPx * 3 > height) continue;
        const color = node.color || theme.muted;
        ctx.globalAlpha = opacity;
        if (focal) {
          paintGraphGlow(ctx, sx, sy, Math.max(16, rPx * (4 + pulse * 0.12)), color,
            [[0, theme.dark ? 0.57 : 0.41], [0.3, 0.23], [0.65, 0.07], [1, 0]]);
        } else if (hovered) {
          paintGraphGlow(ctx, sx, sy, Math.max(11, rPx * 2.8), color, [[0, 0.33], [1, 0]]);
        }
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(sx, sy, rPx, 0, 2 * Math.PI);
        ctx.fill();
        if (focal && theme.dark) {
          ctx.globalAlpha = opacity * (0.17 + 0.037 * pulse);
          ctx.fillStyle = '#fff';
          ctx.fill();
        }
      }
      ctx.shadowColor = withAlpha(theme.bg, 0.82);
      ctx.shadowBlur = 3;
      for (const label of labels) {
        const { focal, hovered, opacity, node } = label.point;
        ctx.globalAlpha = Math.min(1, opacity * (focal || hovered || node.kind === 'project_hub' ? 0.93 : 0.78));
        ctx.font = label.cssFont;
        ctx.fillStyle = focal || hovered || node.kind === 'project_hub' ? theme.text : theme.muted;
        ctx.fillText(label.text, label.x, label.baseline);
      }
      ctx.shadowBlur = 0;
      ctx.globalAlpha = 1;
      const current = positions[layout.focusId];
      if (this.transition || (current?.focal && current.sx >= 0 && current.sy >= 0 && current.sx <= width && current.sy <= height)) {
        this.queueFrame();
      }
      else this.stopFrame();
    }

    drawNebula(ctx, layout, positions, theme, zoom) {
      for (const galaxy of layout.galaxies) {
        const hub = positions[galaxy.hubId];
        if (!hub) continue;
        const radius = Math.max(35, galaxy.radius * zoom * 1.22);
        const darkness = theme.dark ? 1 : 0.74;
        ctx.globalAlpha = hub.alpha;
        paintGraphGlow(ctx, hub.sx, hub.sy, radius, galaxy.color || theme.muted,
          [[0, 0.19 * darkness], [0.46, 0.063 * darkness], [1, 0]]);
        // The subtle radial bands follow the atlas galaxy radius and never define star positions.
        paintGraphGlow(ctx, hub.sx, hub.sy, radius, galaxy.color || theme.muted,
          [[0, 0], [0.29, 0], [0.32, 0.032 * darkness], [0.35, 0], [0.59, 0], [0.63, 0.02 * darkness], [0.66, 0], [1, 0]]);
      }
      for (const branch of layout.subGalaxies) {
        const star = positions[branch.id];
        if (!star) continue;
        ctx.globalAlpha = star.opacity;
        paintGraphGlow(ctx, star.sx, star.sy, Math.max(14, branch.radius * zoom * 1.2), branch.color || theme.muted,
          [[0, theme.dark ? 0.085 : 0.065], [1, 0]]);
      }
      ctx.globalAlpha = 1;
    }

    drawEdges(ctx, positions, edges, focusId, theme) {
      for (const edge of edges) {
        if (!localEdgeVisible(edge, focusId, this.hoveredId)) continue;
        const a = positions[edge.source];
        const b = positions[edge.target];
        if (!a || !b || (a.sx === b.sx && a.sy === b.sy)) continue;
        const hovered = a.hovered || b.hovered;
        const lateral = edge.relation === 'depends_on' || edge.relation === 'derived_from';
        const color = a.node.color || theme.muted;
        ctx.globalAlpha = Math.min(a.opacity, b.opacity) * (edge.opacity ?? 1);
        ctx.setLineDash(lateral ? [2.5, 3.5] : []);
        if (lateral) ctx.strokeStyle = withAlpha(color, hovered ? 0.64 : 0.48);
        else {
          const gradient = ctx.createLinearGradient(a.sx, a.sy, b.sx, b.sy);
          gradient.addColorStop(0, withAlpha(color, hovered ? 0.65 : 0.5));
          gradient.addColorStop(0.58, withAlpha(color, hovered ? 0.31 : 0.22));
          gradient.addColorStop(1, withAlpha(b.node.color || color, 0.035));
          ctx.strokeStyle = gradient;
        }
        ctx.lineWidth = hovered ? 0.95 : lateral ? 0.75 : clamp((edge.width || 1) * 0.43, 0.55, 0.82);
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }

    point(event) {
      const rect = this.canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    hitTest({ x, y }) {
      let closest = Infinity;
      let id = null;
      const overview = this.layout?.kind === 'activity';
      for (const { node, sx, sy, rPx, alpha } of Object.values(this.positions || {})) {
        if (!this.layout.nodes[node.id] || alpha < 0.25 || (overview && node.kind !== 'project_hub')) continue;
        const distance = Math.hypot(sx - x, sy - y);
        if (distance < closest && distance <= Math.max(7, rPx + 3)) {
          closest = distance;
          id = node.id;
        }
      }
      return id || this.labels?.find(({ left, right, top, bottom, point }) =>
        x >= left && x <= right && y >= top && y <= bottom && this.layout.nodes[point.node.id])?.point.node.id || null;
    }

    scheduleHoverClear() {
      if (!this.hoveredId) return;
      this.win.clearTimeout(this.hoverTimer);
      // Keep the hovered code reachable while the pointer travels from a star to the readout.
      this.hoverTimer = this.win.setTimeout(() => {
        if (!this.readout?.contains(this.readout.ownerDocument.activeElement)) this.setHover(null);
      }, 560);
    }

    setHover(id, redraw = true) {
      const previous = this.hoveredId;
      this.win?.clearTimeout(this.hoverTimer);
      this.hoveredId = this.layout?.nodes[id] ? id : null;
      this.updateReadout();
      this.canvas?.classList.toggle('is-hovering', Boolean(this.hoveredId));
      if (this.hoveredId !== previous && redraw) this.draw();
    }

    onWheel(event) {
      event.preventDefault();
      const point = this.point(event);
      if (this.transition) this.transition.target = null;
      this.manuallyMoved = true;
      const { x, y, zoom } = this.camera;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1;
      const next = clamp(zoom * Math.exp(-event.deltaY * unit * 0.0016),
        Math.max(LOCAL_MIN_ZOOM, Math.min(0.12, this.fittedCamera().zoom)), 3.5);
      this.camera = {
        x: x + (point.x - this.width / 2) * (1 / zoom - 1 / next),
        y: y + (point.y - this.height / 2) * (1 / zoom - 1 / next),
        zoom: next
      };
      this.draw();
      this.setHover(this.hitTest(point));
    }

    onPointerDown(event) {
      if (event.button !== 0 || this.drag) return;
      const start = this.point(event);
      this.drag = { start, last: start, id: event.pointerId, moved: false };
      this.canvas.setPointerCapture(event.pointerId);
    }

    onPointerMove(event) {
      const point = this.point(event);
      const drag = this.drag;
      if (!drag) {
        const id = this.hitTest(point);
        if (id) this.setHover(id);
        else this.scheduleHoverClear();
        return;
      }
      if (drag.id !== event.pointerId) return;
      if (!drag.moved && Math.hypot(point.x - drag.start.x, point.y - drag.start.y) < 4) return;
      drag.moved = true;
      this.manuallyMoved = true;
      if (this.transition) this.transition.target = null;
      this.camera = {
        x: this.camera.x - (point.x - drag.last.x) / this.camera.zoom,
        y: this.camera.y - (point.y - drag.last.y) / this.camera.zoom,
        zoom: this.camera.zoom
      };
      drag.last = point;
      this.setHover(null, false);
      this.draw();
    }

    onPointerUp(event) {
      if (this.drag?.id !== event.pointerId) return;
      const id = this.hitTest(this.point(event));
      if (!this.drag.moved && id) void this.openNode(id, event.ctrlKey || event.metaKey);
      this.drag = null;
    }

    locate() {
      const { focusId, project, kind } = this.layout || {};
      const known = focusId && this.topology?.nodes[focusId];
      return this.plugin.openAgentDeckGraph({
        project: project || undefined,
        focusId: known && kind !== 'activity' ? focusId : undefined
      });
    }

    async openNode(id, newTab) {
      let node = this.layout?.nodes[id] || this.topology?.nodes[id];
      if (!node) return;
      if (this.layout.kind === 'activity') {
        const hubId = this.topology.projects.find(({ name }) => name === node.project)?.hubId;
        node = this.topology.nodes[hubId] || node;
      }
      if (node.virtual) return this.plugin.openAgentDeckGraph({ project: node.project, focusId: node.id });
      const file = this.app.vault.getAbstractFileByPath(node.path);
      if (!(file instanceof TFile)) return;
      const workspace = this.app.workspace;
      const recent = workspace.getMostRecentLeaf(workspace.rootSplit) || this.plugin.documentLeaf();
      const existing = this.plugin.rootDocuments?.().find((leaf) => leaf.view?.file?.path === file.path);
      let leaf = existing || recent;
      if (newTab || !leaf) {
        if (recent) workspace.setActiveLeaf(recent, { focus: false });
        leaf = workspace.getLeaf('tab');
      }
      await leaf?.openFile(file, { active: true });
      if (leaf) await workspace.revealLeaf(leaf);
    }

    async onClose() {
      this.stopFrame();
      this.transition = null;
      this.unsubscribe?.();
      this.domEvents?.abort();
      this.resizeObserver?.disconnect();
      this.visibilityObserver?.disconnect();
      this.drag = null;
      for (const timer of [this.copyTimer, this.hoverTimer, this.refreshTimer]) this.win?.clearTimeout(timer);
      this.refreshTimer = 0;
      this.containerEl.classList.remove('ad-graph-host');
      this.contentEl.classList.remove('ad-graph', 'ad-local-graph');
      this.contentEl.replaceChildren();
      this.canvas = this.ctx = this.stage = this.readout = this.list = null;
      this.visible = false;
    }
  };
}

module.exports = { AGENTDECK_LOCAL_GRAPH_TYPE, createLocalGraphViewClass, layoutLocalLabels, localScreenRadius, localEdgeVisible };
