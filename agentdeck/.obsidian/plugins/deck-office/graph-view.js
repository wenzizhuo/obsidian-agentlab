'use strict';

/**
 * AgentDeck Graph view — native Canvas 2D ItemView.
 *
 * Zero third-party dependencies. Data/topology/geometry come from the sibling
 * module `graph-layout.js` (consumed through the documented contract), so this
 * file only owns: DOM chrome, vault + SQLite collection, camera, hit testing,
 * the 300ms layout transition, and Canvas 2D painting.
 */

const AGENTDECK_GRAPH_TYPE = 'agentdeck-graph';
const { INBOX_COLOR, INBOX_FILTER_KEY, rotateBeltPosition, resolveGraphNode } = require('./graph-layout.js');

const PRESETS = ['all', '24h', '7d', '30d', '120d', '360d', 'custom'];
const TIME_FIELDS = ['updated_at', 'created_at'];
const TAU = Math.PI * 2;
const BELT_OMEGA = 0.022;
const BELT_EASE_MS = 250;
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const TRANSITION_MS = 300;
const CAMERA_MS = 240;
const ZOOM_MIN = 0.18;
const ZOOM_MAX = 4.5;
const DEBOUNCE_MS = 350;
const MAX_DPR = 3;
const CLOSED_ALPHA = 0.66;
const LABEL_TIERS = [
  { priority: 1000, weight: '600', brightness: 0.94 },
  { priority: 600, size: 10.2, weight: '500', brightness: 0.86, fade: [1.15, 1.55] },
  { priority: 200, size: 9.4, weight: '400', brightness: 0.74, fade: [1.80, 2.40] },
  { priority: 0, size: 9.0, weight: '400', brightness: 0.68, fade: [2.45, 3.20] }
];
const LABEL_FOCUS = {
  hovered: 4, selected: 3, ancestor: 2, child: 1
};
const WIDE_LABEL_CHAR = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f000}-\u{1faff}\u{20000}-\u{3fffd}]/u;
/** Hard stop for the live-physics RAF loop (~20s at 60fps). */
const PHYSICS_MAX_FRAMES = 1200;

const GRAPH_UI = {
  zh: {
    title: 'AgentDeck 图谱',
    filterTitle: '筛选',
    projects: '项目',
    projectCount: '{count} 项目',
    presets: { all: '全部', '24h': '24h', '7d': '7d', '30d': '30d', '120d': '120d', '360d': '360d', custom: '自定义' },
    timeFields: { updated_at: '更新时间', created_at: '创建时间' },
    fitView: '适应画布',
    resetLayout: '重置布局',
    empty: '当前筛选条件下暂无匹配节点',
    from: '起',
    to: '止',
    inboxTag: '其他任务',
    nodeCount: '{visible}/{total} 节点'
  },
  en: {
    title: 'AgentDeck Graph',
    filterTitle: 'Filter',
    projects: 'Projects',
    projectCount: '{count} projects',
    presets: { all: 'All', '24h': '24h', '7d': '7d', '30d': '30d', '120d': '120d', '360d': '360d', custom: 'Custom' },
    timeFields: { updated_at: 'Updated', created_at: 'Created' },
    fitView: 'Fit view',
    resetLayout: 'Reset layout',
    empty: 'No matching nodes for current filters',
    from: 'From',
    to: 'To',
    inboxTag: 'Inbox',
    nodeCount: '{visible}/{total} nodes'
  }
};

/* ------------------------------------------------------------------ */
/* Small pure helpers                                                  */
/* ------------------------------------------------------------------ */

function clamp(value, lo, hi) {
  if (!Number.isFinite(value)) return lo;
  return value < lo ? lo : value > hi ? hi : value;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function easeInOut(t) {
  const k = clamp(t, 0, 1);
  return k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
}

function easeOut(t) {
  return 1 - Math.pow(1 - clamp(t, 0, 1), 3);
}

/** Accepts an array, a Set, or a plain id->truthy map. */
function toIdList(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    const out = [];
    for (const entry of value) {
      if (entry === undefined || entry === null) continue;
      out.push(typeof entry === 'object' && entry.id !== undefined ? String(entry.id) : String(entry));
    }
    return out;
  }
  if (typeof value === 'object') {
    if (typeof value.has === 'function' && typeof value.forEach === 'function') {
      const out = [];
      value.forEach((entry) => {
        if (entry === undefined || entry === null) return;
        out.push(typeof entry === 'object' && entry.id !== undefined ? String(entry.id) : String(entry));
      });
      return out;
    }
    return Object.keys(value);
  }
  return [];
}

function parseIsoDateParts(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const y = +m[1], mon = +m[2], day = +m[3];
  if (mon < 1 || mon > 12 || day < 1 || day > 31) return null;
  const d = new Date(y, mon - 1, day, 0, 0, 0, 0);
  if (d.getFullYear() !== y || d.getMonth() !== mon - 1 || d.getDate() !== day) return null;
  return { y, mon, day };
}

function parseDateStart(value) {
  const parts = parseIsoDateParts(value);
  if (!parts) return null;
  const ms = new Date(parts.y, parts.mon - 1, parts.day, 0, 0, 0, 0).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function parseDateEnd(value) {
  const parts = parseIsoDateParts(value);
  if (!parts) return null;
  const ms = new Date(parts.y, parts.mon - 1, parts.day, 23, 59, 59, 999).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function parseColor(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  if (text.charAt(0) === '#') {
    let hex = text.slice(1);
    if (hex.length === 3) hex = hex.charAt(0) + hex.charAt(0) + hex.charAt(1) + hex.charAt(1) + hex.charAt(2) + hex.charAt(2);
    if (hex.length === 8) hex = hex.slice(0, 6);
    if (hex.length !== 6) return null;
    const num = parseInt(hex, 16);
    if (!Number.isFinite(num)) return null;
    return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
  }
  const match = text.match(/^rgba?\(([^)]+)\)$/i);
  if (match) {
    const parts = match[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    return {
      r: clamp(parseFloat(parts[0]), 0, 255),
      g: clamp(parseFloat(parts[1]), 0, 255),
      b: clamp(parseFloat(parts[2]), 0, 255)
    };
  }
  return null;
}

function withAlpha(color, alpha) {
  const rgb = parseColor(color);
  if (!rgb) return 'rgba(130, 145, 170, ' + clamp(alpha, 0, 1) + ')';
  return 'rgba(' + Math.round(rgb.r) + ', ' + Math.round(rgb.g) + ', ' + Math.round(rgb.b) + ', ' + clamp(alpha, 0, 1) + ')';
}

function makeEl(doc, tag, cls, text) {
  const el = doc.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = text;
  return el;
}

function normalizeProjects(projects) {
  if (!Array.isArray(projects)) return [];
  return [...new Set(projects.filter((name) => typeof name === 'string').map((name) => name.trim()).filter(Boolean))];
}

function labelTier(node) {
  const weight = node.weight || 1;
  if (node.kind === 'project_hub' || node.kind === 'dashboard') return 0;
  if (node.kind === 'card' && node.depth === 1 && !node.isInbox && weight >= 3) return 1;
  if ((node.depth === 1 && !node.isInbox) || (node.depth === 2 && weight >= 2)) return 2;
  return 3;
}

function compactCardLabel(node, text) {
  const prefix = node.code && text.startsWith(node.code + ' ') ? node.code + ' ' : '';
  if (text === node.code) return text;
  let width = 0;
  let title = '';
  for (const char of text.slice(prefix.length)) {
    width += WIDE_LABEL_CHAR.test(char) ? 2 : 1;
    if (width > 12) return prefix + title + '…';
    title += char;
  }
  return text;
}

function circleOverlapsRect({ sx, sy, rPx }, rect) {
  const dx = sx - clamp(sx, rect.left, rect.right);
  const dy = sy - clamp(sy, rect.top, rect.bottom);
  return dx * dx + dy * dy < rPx * rPx;
}

function normalizePathKey(value) {
  if (typeof value !== 'string' || !value) return '';
  let key = value.replace(/\\/g, '/').trim();
  while (key.indexOf('./') === 0) key = key.slice(2);
  return key;
}

function indexPrimaryEdges(edges) {
  const parentOf = new Map();
  const childrenOf = new Map();
  for (const { source, target } of edges || []) {
    if (!parentOf.has(target)) parentOf.set(target, source);
    if (!childrenOf.has(source)) childrenOf.set(source, []);
    childrenOf.get(source).push(target);
  }
  return { parentOf, childrenOf };
}

function subtreeIds(childrenOf, roots) {
  const seen = new Set(roots);
  const queue = [...seen];
  for (let i = 0; i < queue.length; i += 1) {
    for (const child of childrenOf.get(queue[i]) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return seen;
}

/** Supply branch bounds for layout engines that only describe project galaxies. */
function subGalaxiesFor(layout) {
  const { childrenOf } = indexPrimaryEdges(layout.primaryEdges);
  const nodes = layout.nodes || {};
  const subGalaxies = [];
  for (const [id, children] of childrenOf) {
    if (nodes[id]?.kind !== 'project_hub') continue;
    for (const rootId of children) {
      const root = nodes[rootId];
      if (!root || root.kind !== 'card' || !childrenOf.has(rootId)) continue;
      let radius = 0;
      for (const memberId of subtreeIds(childrenOf, [rootId])) {
        const member = nodes[memberId];
        if (!member) continue;
        radius = Math.max(radius, Math.hypot(member.x - root.x, member.y - root.y) + (member.r || 0));
      }
      subGalaxies.push({ id: rootId, cx: root.x, cy: root.y, radius, color: root.color });
    }
  }
  return subGalaxies;
}

function collectGraphItems(view) {
  const files = view.app && view.app.vault ? view.app.vault.getMarkdownFiles() : [];
  const cache = view.app ? view.app.metadataCache : null;
  const db = view.readDatabaseLinks();

  view.dbTasksByPath = db.byPath;
  view.dbTasksById = db.byId;

  const items = [];
  for (const file of files || []) {
    if (!file || !file.path) continue;
    let frontmatter = null;
    try {
      const fileCache = cache && cache.getFileCache ? cache.getFileCache(file) : null;
      frontmatter = (fileCache && fileCache.frontmatter) || null;
    } catch (err) {
      frontmatter = null;
    }
    const stat = file.stat || {};
    const key = normalizePathKey(file.path);
    const task = view.dbTasksByPath[key] || view.dbTasksByPath[file.path] || null;
    items.push({
      id: key,
      path: file.path,
      basename: file.basename || key.replace(/^.*\//, '').replace(/\.md$/i, ''),
      mtime: stat.mtime || 0,
      ctime: stat.ctime || 0,
      frontmatter,
      dbParentId: task && task.parentId ? task.parentId : null,
      dbTaskId: task && task.id ? task.id : null
    });
  }
  view.items = items;

  let preset = null;
  try {
    preset = view.plugin && typeof view.plugin.readGraphPreset === 'function' ? view.plugin.readGraphPreset() : null;
  } catch (err) {
    preset = null;
  }
  view.graphPreset = preset && typeof preset === 'object' ? preset : null;
  view.presetHint = typeof preset === 'string' && PRESETS.indexOf(preset) >= 0 ? preset : null;

  return items;
}

/**
 * Optional SQLite parent links. Silently degrades to empty maps when the
 * database file is missing or `node:sqlite` is unavailable.
 */
function readGraphDatabaseLinks(view) {
  const byPath = {};
  const byId = {};
  const root = view.plugin && view.plugin.root;
  if (!root) return { byPath, byId };

  const register = (row) => {
    if (!row || row.id === undefined || row.id === null) return null;
    const id = String(row.id);
    const record = byId[id] || (byId[id] = { id, parentId: null, mirrorPath: null });
    if (row.parent_id !== undefined && row.parent_id !== null && row.parent_id !== '') {
      record.parentId = String(row.parent_id);
    }
    if (row.mirror_path !== undefined && row.mirror_path !== null && row.mirror_path !== '') {
      record.mirrorPath = String(row.mirror_path);
      const key = normalizePathKey(record.mirrorPath);
      if (key) byPath[key] = record;
      byPath[record.mirrorPath] = record;
    }
    return record;
  };

  const path = require('node:path');
  const dbPath = path.join(root, '.agentdeck', 'state', 'agentdeck.db');

  // Use ONLY reader.cjs's committed in-memory WAL snapshot so WAL-mode DBs
  // without -wal/-shm sidecars are read cleanly and we NEVER open the live
  // database file directly (which could create sidecars or fail on WAL locks).
  try {
    const reader = require('./reader.cjs');
    if (reader && typeof reader.readTaskRows === 'function') {
      const snap = reader.readTaskRows(dbPath, view.dbSnapshot);
      if (snap && snap.state === 'ok') {
        view.dbSnapshot = snap;
        for (const row of snap.rows || []) {
          if ((row.parent_id !== undefined && row.parent_id !== null && row.parent_id !== '') ||
              (row.mirror_path !== undefined && row.mirror_path !== null && row.mirror_path !== '')) {
            register(row);
          }
        }
        return { byPath, byId };
      }
      if (snap && snap.state === 'missing') {
        view.dbSnapshot = null;
        return { byPath, byId };
      }
    }
  } catch (err) {
    return { byPath: {}, byId: {} };
  }
  return { byPath, byId };
}

function readGraphTheme(contentEl) {
  const fallback = {
    bg: '#1e1e1e',
    panel: '#262626',
    border: '#3a3a3a',
    text: '#dcddde',
    muted: '#9a9a9a',
    accent: '#7c8cf8',
    font: 'sans-serif'
  };
  let style = null;
  try {
    if (contentEl?.ownerDocument?.defaultView || typeof getComputedStyle === 'function') {
      style = contentEl?.ownerDocument?.defaultView?.getComputedStyle(contentEl) || getComputedStyle(contentEl);
    }
  } catch (err) {
    style = null;
  }
  const read = (name, key) => {
    let value = '';
    try {
      value = style ? String(style.getPropertyValue(name) || '').trim() : '';
    } catch (err) {
      value = '';
    }
    return value || fallback[key];
  };
  const theme = {
    bg: read('--background-primary', 'bg'),
    panel: read('--background-secondary', 'panel'),
    border: read('--background-modifier-border', 'border'),
    text: read('--text-normal', 'text'),
    muted: read('--text-muted', 'muted'),
    accent: read('--interactive-accent', 'accent'),
    font: 'sans-serif'
  };
  try {
    if (style && style.fontFamily) theme.font = style.fontFamily;
  } catch (err) {
    /* keep fallback */
  }
  theme.dark = isDarkGraphTheme(contentEl?.ownerDocument);
  return theme;
}

/** Best-effort dark-mode detection for the nebula glow mix. */
function isDarkGraphTheme(doc) {
  try {
    const body = (doc || (typeof document !== 'undefined' ? document : null))?.body;
    if (body && body.classList) {
      if (body.classList.contains('theme-light')) return false;
      if (body.classList.contains('theme-dark')) return true;
    }
  } catch (err) {
    /* fall through */
  }
  return true;
}

function paintGraphGlow(ctx, x, y, radius, color, stops, inner = 0) {
  let gradient;
  try {
    gradient = ctx.createRadialGradient(x, y, inner, x, y, radius);
  } catch (err) {
    return;
  }
  if (!gradient) return;
  for (const [offset, alpha] of stops) gradient.addColorStop(offset, withAlpha(color, alpha));
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, TAU);
  ctx.fill();
}

function traceGraphArc(ctx, a, b, width = 70, curvature = 0.2) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const distance = Math.hypot(dx, dy) || 1;
  const bend = Math.min(width, distance * Math.abs(curvature)) * Math.sign(curvature);
  const cx = (a.x + b.x) / 2 - dy / distance * bend;
  const cy = (a.y + b.y) / 2 + dx / distance * bend;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  if (bend) ctx.quadraticCurveTo(cx, cy, b.x, b.y);
  else ctx.lineTo(b.x, b.y);
  return { cx, cy };
}

function strokeGraphRing(ctx, x, y, radius, color, width, dash = []) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.setLineDash(dash);
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, TAU);
  ctx.stroke();
  if (dash.length) ctx.setLineDash([]);
}

function graphLabelOverlaps(rect, accepted, gapX = 6, gapY = 4) {
  return accepted.some((other) =>
    rect.left < other.right + gapX && rect.right > other.left - gapX &&
    rect.top < other.bottom + gapY && rect.bottom > other.top - gapY);
}

/* ------------------------------------------------------------------ */
/* View factory                                                        */
/* ------------------------------------------------------------------ */

function createGraphViewClass(deps) {
  const options = deps || {};
  const ItemView = options.ItemView;
  const TFile = options.TFile;
  const Notice = options.Notice;
  const setIcon = options.setIcon;
  const injectedLayout = options.layoutEngine || null;

  function setControlIcon(el, icon, fallback) {
    try {
      if (typeof setIcon === 'function') setIcon(el, icon);
    } catch (err) {
      /* fall back to text */
    }
    if (!el.firstChild) el.textContent = fallback;
  }

  class AgentDeckGraphView extends ItemView {
    constructor(leaf, plugin) {
      super(leaf);
      this.plugin = plugin;
      this.loadProjectPositions();
      this.lang = plugin && plugin.lang ? plugin.lang : 'zh';
      this.layoutEngine = injectedLayout || require('./graph-layout.js');

      this.filter = { preset: 'all', timeField: 'updated_at', fromDate: '', toDate: '', projects: [] };
      this.filterOpen = false;
      this.graphPreset = null;
      this.presetHint = null;
      this.presetHintApplied = false;

      this.camera = { x: 0, y: 0, zoom: 1 };
      this.width = 0;
      this.height = 0;
      this.dpr = 1;

      this.hoveredId = null;
      this.selectedId = null;
      this.drag = null;
      this.galaxyDragOffset = null;
      this.pointerId = null;

      this.current = null;
      this.transition = null;
      this.rafId = 0;
      this.camRafId = 0;
      this.minZoom = ZOOM_MIN;

      // Live drag physics and ambient animation.
      this.liveNodes = null;
      this.physicsDragId = null;
      this.pinnedId = null;
      this.pinnedX = 0;
      this.pinnedY = 0;
      this.physicsRafId = 0;
      this.pulseRafId = 0;
      this.pulseActive = false;
      this.beltAngle = 0;
      this.beltSpeedFactor = 1;
      this.beltLastTickMs = 0;
      this.motionPreference = null;
      this.onAmbientMotionChange = null;
      this.debounceTimer = 0;
      this.resizeObserver = null;
      this.themeCache = null;
      this.eventsBound = false;
      this.posMap = {};
      this.styleNodes = {};
      this.focusSet = null;
      this.focusAncestors = new Set();
      this.focusDirectChildren = new Set();
      this.items = [];
      this.topology = null;
      this.filtered = null;
      this.dbTasksByPath = {};
      this.dbTasksById = {};

      this.canvas = null;
      this.triggerEl = null;
      this.triggerLabelEl = null;
      this.popoverEl = null;
      this.countEl = null;
      this.customDatesEl = null;
      this.fromInput = null;
      this.toInput = null;
      this.timeFieldButtons = [];
      this.projectListEl = null;
      this.resetRowEl = null;
      this.projectButtons = new Map();
      this.projectChoicesKey = '';
      this.fitBtn = null;
      this.emptyEl = null;
      this.presetButtons = [];
    }

    /* ---------------- Obsidian view metadata ---------------- */

    getViewType() {
      return AGENTDECK_GRAPH_TYPE;
    }

    getDisplayText() {
      return this.lang === 'en' ? GRAPH_UI.en.title : GRAPH_UI.zh.title;
    }

    getIcon() {
      return 'git-fork';
    }

    getState() {
      return {
        preset: this.filter.preset,
        timeField: this.filter.timeField,
        fromDate: this.filter.fromDate,
        toDate: this.filter.toDate,
        projects: this.filter.projects.slice()
      };
    }

    async setState(state, result) {
      if (state && typeof state === 'object') {
        if (PRESETS.indexOf(state.preset) >= 0) {
          this.filter.preset = state.preset;
          this.presetHintApplied = true;
        }
        if (TIME_FIELDS.indexOf(state.timeField) >= 0) this.filter.timeField = state.timeField;
        if (typeof state.fromDate === 'string') this.filter.fromDate = parseIsoDateParts(state.fromDate) ? state.fromDate.trim() : '';
        if (typeof state.toDate === 'string') this.filter.toDate = parseIsoDateParts(state.toDate) ? state.toDate.trim() : '';
        this.filter.projects = normalizeProjects(state.projects);
      }
      if (typeof super.setState === 'function') await super.setState(state, result);
      if (this.canvas) this.refresh(true);
    }

    /* ---------------- i18n ---------------- */

    strings() {
      const base = GRAPH_UI[this.lang] || GRAPH_UI.zh;
      let external = null;
      try {
        const plugin = this.plugin;
        if (plugin && typeof plugin.ui === 'function') external = plugin.ui(this.lang);
        else if (plugin && plugin.UI && typeof plugin.UI === 'object') external = plugin.UI[this.lang];
      } catch (err) {
        external = null;
      }
      const inboxTag = this.plugin?.inboxTitle || external?.inboxTag || base.inboxTag;
      if (!external || typeof external !== 'object') return inboxTag === base.inboxTag ? base : { ...base, inboxTag };
      const merged = { ...base, ...external, inboxTag };
      for (const key of ['presets', 'timeFields']) {
        const extra = external[key];
        if (extra && typeof extra === 'object') merged[key] = Object.assign({}, base[key] || {}, extra);
      }
      return merged;
    }

    presetLabel(preset) {
      const table = this.strings().presets || {};
      return table[preset] || preset;
    }

    loadProjectPositions() {
      this.projectPositions = this.sanitizeProjectPositions(this.plugin?.settings?.graphProjectPositions);
    }

    sanitizeProjectPositions(positions) {
      return Object.fromEntries(Object.entries(positions || {}).flatMap(([project, pos]) =>
        Number.isFinite(pos?.x) && Number.isFinite(pos?.y) ? [[project, { x: pos.x, y: pos.y }]] : []));
    }

    hasCustomProjectPositions() {
      return Object.keys(this.projectPositions).length > 0;
    }

    saveProjectPositions() {
      if (!this.plugin) return;
      const settings = this.plugin.settings ||= {};
      this.projectPositions = this.sanitizeProjectPositions(this.projectPositions);
      if (this.hasCustomProjectPositions()) settings.graphProjectPositions = this.projectPositions;
      else delete settings.graphProjectPositions;
      try {
        Promise.resolve(this.plugin.saveData?.(settings)).catch(() => {});
      } catch (err) {
        /* ignore */
      }
    }

    resetProjectPositions() {
      this.projectPositions = {};
      this.saveProjectPositions();
      this.syncControls();
      this.relayout(true);
      this.fitToBounds(this.current && this.current.bounds, true);
    }

    /* ---------------- DOM construction ---------------- */

    async onOpen() {
      this.loadProjectPositions();
      this.containerEl.classList.add('ad-graph-host');
      const root = this.contentEl;
      const doc = root.ownerDocument || document;
      if (typeof root.replaceChildren === 'function') root.replaceChildren();
      root.classList.add('ad-graph');

      const table = this.strings();
      const stage = makeEl(doc, 'div', 'ad-graph-stage');

      const canvas = makeEl(doc, 'canvas', 'ad-graph-canvas');
      canvas.setAttribute('aria-label', table.title);
      canvas.tabIndex = 0;
      stage.appendChild(canvas);
      this.canvas = canvas;

      const controls = makeEl(doc, 'div', 'ad-graph-controls');
      const controlRow = makeEl(doc, 'div', 'ad-graph-control-row');
      const trigger = makeEl(doc, 'button', 'ad-graph-btn ad-graph-trigger');
      trigger.type = 'button';
      trigger.setAttribute('aria-expanded', 'false');
      const filterIcon = makeEl(doc, 'span', 'ad-graph-trigger-icon');
      filterIcon.setAttribute('aria-hidden', 'true');
      setControlIcon(filterIcon, 'sliders-horizontal', '☷');
      trigger.appendChild(filterIcon);
      this.triggerLabelEl = makeEl(doc, 'span', 'ad-graph-trigger-label');
      trigger.appendChild(this.triggerLabelEl);
      const caret = makeEl(doc, 'span', 'ad-graph-trigger-caret');
      caret.setAttribute('aria-hidden', 'true');
      trigger.appendChild(caret);
      trigger.addEventListener('click', () => this.setFilterOpen(!this.filterOpen));
      controlRow.appendChild(trigger);
      this.triggerEl = trigger;

      const fitBtn = makeEl(doc, 'button', 'ad-graph-btn ad-graph-fit-btn');
      fitBtn.type = 'button';
      setControlIcon(fitBtn, 'maximize', '⤢');
      fitBtn.addEventListener('click', () => {
        if (this.filterOpen) this.setFilterOpen(false);
        this.fitToBounds(this.current && this.current.bounds, true);
      });
      controlRow.appendChild(fitBtn);
      this.fitBtn = fitBtn;
      controls.appendChild(controlRow);

      const popover = makeEl(doc, 'div', 'ad-graph-popover');
      popover.hidden = true;
      this.popoverEl = popover;
      const heading = makeEl(doc, 'div', 'ad-graph-popover-head', table.filterTitle);
      const countEl = makeEl(doc, 'span', 'ad-graph-count');
      countEl.setAttribute('role', 'status');
      heading.appendChild(countEl);
      popover.appendChild(heading);
      this.countEl = countEl;

      const presetGrid = makeEl(doc, 'div', 'ad-graph-preset-grid');
      this.presetButtons = [];
      for (const preset of PRESETS) {
        const btn = makeEl(doc, 'button', 'ad-graph-btn ad-graph-preset-btn', this.presetLabel(preset));
        btn.type = 'button';
        btn.dataset.preset = preset;
        btn.addEventListener('click', () => this.setPreset(preset));
        presetGrid.appendChild(btn);
        this.presetButtons.push(btn);
      }

      popover.appendChild(presetGrid);

      const customDates = makeEl(doc, 'div', 'ad-graph-custom-dates');
      const fromLabel = makeEl(doc, 'label', 'ad-graph-date-field');
      fromLabel.appendChild(makeEl(doc, 'span', 'ad-graph-date-label', table.from));
      const fromInput = makeEl(doc, 'input', 'ad-graph-date-input');
      fromInput.type = 'date';
      fromInput.addEventListener('change', () => {
        this.setCustomDates(fromInput.value || '', this.filter.toDate);
      });
      fromLabel.appendChild(fromInput);
      customDates.appendChild(fromLabel);

      const toLabel = makeEl(doc, 'label', 'ad-graph-date-field');
      toLabel.appendChild(makeEl(doc, 'span', 'ad-graph-date-label', table.to));
      const toInput = makeEl(doc, 'input', 'ad-graph-date-input');
      toInput.type = 'date';
      toInput.addEventListener('change', () => {
        this.setCustomDates(this.filter.fromDate, toInput.value || '');
      });
      toLabel.appendChild(toInput);
      customDates.appendChild(toLabel);

      popover.appendChild(customDates);
      this.customDatesEl = customDates;
      this.fromInput = fromInput;
      this.toInput = toInput;

      const timeFieldRow = makeEl(doc, 'div', 'ad-graph-timefield-row');
      this.timeFieldButtons = [];
      for (const field of TIME_FIELDS) {
        const btn = makeEl(doc, 'button', 'ad-graph-btn ad-graph-timefield-btn', table.timeFields[field]);
        btn.type = 'button';
        btn.dataset.timeField = field;
        btn.addEventListener('click', () => this.setTimeField(field));
        timeFieldRow.appendChild(btn);
        this.timeFieldButtons.push(btn);
      }
      popover.appendChild(timeFieldRow);

      const projectSection = makeEl(doc, 'div', 'ad-graph-project-section');
      projectSection.appendChild(makeEl(doc, 'div', 'ad-graph-project-title', table.projects));
      this.projectListEl = makeEl(doc, 'div', 'ad-graph-project-list');
      this.projectListEl.setAttribute('role', 'group');
      this.projectListEl.setAttribute('aria-label', table.projects);
      this.projectChoicesKey = '';
      projectSection.appendChild(this.projectListEl);
      popover.appendChild(projectSection);
      this.resetRowEl = makeEl(doc, 'div', 'ad-graph-reset-row');
      const reset = makeEl(doc, 'button', 'ad-graph-btn ad-graph-reset-btn', table.resetLayout);
      reset.type = 'button';
      reset.addEventListener('click', () => this.resetProjectPositions());
      this.resetRowEl.appendChild(reset);
      popover.appendChild(this.resetRowEl);
      controls.appendChild(popover);

      this.filterDocument = doc;
      this.onFilterPointerDown = (event) => {
        if (this.filterOpen && !controls.contains(event.target)) this.setFilterOpen(false);
      };
      this.onFilterKeyDown = (event) => {
        if (!this.filterOpen || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        this.setFilterOpen(false);
        trigger.focus();
      };
      doc.addEventListener('pointerdown', this.onFilterPointerDown, true);
      doc.addEventListener('keydown', this.onFilterKeyDown, true);
      this.onAmbientMotionChange = () => {
        const hidden = this.documentHidden();
        if (hidden || this.reducedMotion()) {
          this.beltSpeedFactor = 0;
          this.cancelPulse();
        }
        if (!hidden) this.draw();
      };
      doc.addEventListener('visibilitychange', this.onAmbientMotionChange);
      this.motionPreference = doc.defaultView?.matchMedia?.(REDUCED_MOTION_QUERY);
      this.motionPreference?.addEventListener?.('change', this.onAmbientMotionChange);

      const empty = makeEl(doc, 'div', 'ad-graph-empty', table.empty);
      empty.hidden = true;
      stage.appendChild(empty);
      this.emptyEl = empty;

      stage.appendChild(controls);
      root.appendChild(stage);
      this.stageEl = stage;

      this.attachCanvasEvents();
      this.syncControls();
      this.resize();
      this.refresh(false);
      this.fitToBounds(this.current && this.current.bounds, false);

      if (typeof ResizeObserver === 'function') {
        this.resizeObserver = new ResizeObserver(() => this.resize());
        this.resizeObserver.observe(stage);
      }
    }

    attachCanvasEvents() {
      const canvas = this.canvas;
      if (!canvas) return;
      this.handlers = {
        wheel: (event) => this.onWheel(event),
        pointerdown: (event) => this.onPointerDown(event),
        pointermove: (event) => this.onPointerMove(event),
        pointerup: (event) => this.onPointerUp(event),
        pointercancel: (event) => this.onPointerUp(event),
        pointerleave: () => this.onPointerLeave()
      };
      canvas.addEventListener('wheel', this.handlers.wheel, { passive: false });
      canvas.addEventListener('pointerdown', this.handlers.pointerdown);
      canvas.addEventListener('pointermove', this.handlers.pointermove);
      canvas.addEventListener('pointerup', this.handlers.pointerup);
      canvas.addEventListener('pointercancel', this.handlers.pointercancel);
      canvas.addEventListener('pointerleave', this.handlers.pointerleave);
      canvas.style.cursor = 'grab';

      this.windowResize = () => this.resize();
      if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('resize', this.windowResize);
      }
    }

    detachCanvasEvents() {
      const canvas = this.canvas;
      if (canvas && this.handlers) {
        canvas.removeEventListener('wheel', this.handlers.wheel);
        canvas.removeEventListener('pointerdown', this.handlers.pointerdown);
        canvas.removeEventListener('pointermove', this.handlers.pointermove);
        canvas.removeEventListener('pointerup', this.handlers.pointerup);
        canvas.removeEventListener('pointercancel', this.handlers.pointercancel);
        canvas.removeEventListener('pointerleave', this.handlers.pointerleave);
      }
      this.handlers = null;
      if (this.windowResize && typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('resize', this.windowResize);
      }
      this.windowResize = null;
    }

    /* ---------------- filter controls ---------------- */

    setFilterOpen(open) {
      this.filterOpen = open;
      if (this.popoverEl) this.popoverEl.hidden = !open;
      if (this.triggerEl) this.triggerEl.setAttribute('aria-expanded', String(open));
    }

    syncControls() {
      const table = this.strings();
      if (this.resetRowEl) this.resetRowEl.hidden = !this.hasCustomProjectPositions();
      this.syncProjectControls(table);
      if (this.triggerEl) {
        const label = this.filterLabel(table);
        this.triggerLabelEl.textContent = label;
        this.triggerEl.setAttribute('aria-label', table.filterTitle + ': ' + label);
      }
      for (const btn of this.presetButtons || []) {
        const active = btn.dataset.preset === this.filter.preset;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      if (this.customDatesEl) this.customDatesEl.hidden = this.filter.preset !== 'custom';
      if (this.fromInput && this.fromInput.value !== this.filter.fromDate) this.fromInput.value = this.filter.fromDate || '';
      if (this.toInput && this.toInput.value !== this.filter.toDate) this.toInput.value = this.filter.toDate || '';
      for (const btn of this.timeFieldButtons) {
        const active = btn.dataset.timeField === this.filter.timeField;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
      if (this.fitBtn) {
        this.fitBtn.setAttribute('aria-label', table.fitView);
        this.fitBtn.setAttribute('title', table.fitView);
      }
    }

    filterLabel(table) {
      const { preset, projects } = this.filter;
      const timeLabel = this.presetLabel(preset);
      if (!projects.length) return timeLabel;
      const projectLabel = projects.length > 1
        ? table.projectCount.replace('{count}', String(projects.length))
        : projects[0] === INBOX_FILTER_KEY ? table.inboxTag : projects[0];
      return preset === 'all' ? projectLabel : timeLabel + ' · ' + projectLabel;
    }

    syncProjectControls(table) {
      const topology = this.topology;
      const choices = [['', table.presets.all]];
      if (topology) {
        for (const { name } of topology.projects) {
          choices.push([name, name, topology.colors.projects[name]]);
        }
        if (Object.values(topology.nodes).some((node) => !node.project && node.isInbox)) {
          choices.push([INBOX_FILTER_KEY, table.inboxTag, INBOX_COLOR]);
        }
        const available = new Set(choices.slice(1).map(([key]) => key));
        this.filter.projects = this.filter.projects.filter((key) => available.has(key));
      }

      const list = this.projectListEl;
      if (!list) return;
      const choicesKey = JSON.stringify(choices);
      if (choicesKey !== this.projectChoicesKey) {
        this.projectChoicesKey = choicesKey;
        this.projectButtons.clear();
        const doc = list.ownerDocument;
        const buttons = choices.map(([key, label, color]) => {
          const button = makeEl(doc, 'button', 'ad-graph-btn ad-graph-project-btn');
          button.type = 'button';
          button.dataset.project = key;
          button.title = label;
          if (color) {
            const dot = makeEl(doc, 'span', 'ad-graph-dot');
            dot.style.background = color;
            dot.setAttribute('aria-hidden', 'true');
            button.appendChild(dot);
          }
          button.appendChild(makeEl(doc, 'span', 'ad-graph-project-name', label));
          button.addEventListener('click', () => this.toggleProject(key));
          this.projectButtons.set(key, button);
          return button;
        });
        list.replaceChildren(...buttons);
      }
      for (const [key, button] of this.projectButtons) {
        const active = key ? this.filter.projects.includes(key) : this.filter.projects.length === 0;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
      }
    }

    toggleProject(key) {
      const { projects } = this.filter;
      if (!key) this.filter.projects = [];
      else if (projects.includes(key)) this.filter.projects = projects.filter((name) => name !== key);
      else this.filter.projects = [...projects, key];
      this.applyFilterChange();
    }

    setPreset(preset) {
      if (PRESETS.indexOf(preset) < 0) return;
      this.filter.preset = preset;
      this.presetHintApplied = true;
      this.applyFilterChange();
    }

    toggleTimeField() {
      this.setTimeField(this.filter.timeField === 'updated_at' ? 'created_at' : 'updated_at');
    }

    setTimeField(field) {
      if (!TIME_FIELDS.includes(field) || field === this.filter.timeField) return;
      this.filter.timeField = field;
      this.applyFilterChange();
    }

    setCustomDates(fromDate, toDate) {
      this.filter.fromDate = parseIsoDateParts(fromDate) ? String(fromDate).trim() : '';
      this.filter.toDate = parseIsoDateParts(toDate) ? String(toDate).trim() : '';
      this.applyFilterChange();
    }

    applyFilterChange() {
      this.requestedHubId = null;
      this.syncControls();
      this.refresh(true);
      this.fitToBounds(this.current && this.current.bounds, true);
      if (this.app && this.app.workspace && typeof this.app.workspace.requestSaveLayout === 'function') {
        this.app.workspace.requestSaveLayout();
      }
    }

    focusNode(nodeId, project) {
      if (!this.topology) this.refresh(false);
      if (!this.topology) return false;
      const node = resolveGraphNode(this.topology, nodeId);
      const projectKey = node ? node.project || INBOX_FILTER_KEY : project;
      const targetProject = this.topology.projects.find(({ name }) => name === projectKey);
      if (!node && !targetProject && projectKey !== INBOX_FILTER_KEY) return false;

      const targetId = node?.id || targetProject?.hubId;
      const hubId = node?.kind === 'project_hub' ? targetId : targetProject?.hubId;
      this.filter.projects = [projectKey];
      this.requestedHubId = hubId;
      const filtered = this.layoutEngine.applyTimeFilter(this.topology, this.filterOptions());
      if (!node || (targetId && !filtered.visibleNodeIds.has(targetId))) this.filter.preset = 'all';
      this.refresh(true);

      const target = this.current?.nodes[targetId];
      this.selectedId = target?.id || null;
      this.hoveredId = null;
      this.fitToBounds(this.current?.bounds, true);
      if (target && target.kind !== 'project_hub') {
        const camera = { x: target.x, y: target.y, zoom: clamp(16 / target.r, this.baseFitZoom || ZOOM_MIN, ZOOM_MAX) };
        if (this.reducedMotion()) {
          this.camera = camera;
          this.draw();
        } else {
          this.animateCamera(camera);
        }
      }
      this.app?.workspace?.requestSaveLayout?.();
      return Boolean(target || projectKey === INBOX_FILTER_KEY);
    }

    /* ---------------- data collection ---------------- */

    collectItems() {
      this.bindVaultEvents();
      return collectGraphItems(this);
    }

    readDatabaseLinks() {
      return readGraphDatabaseLinks(this);
    }

    bindVaultEvents() {
      if (this.eventsBound) return;
      this.eventsBound = true;
      const app = this.app;
      if (!app) return;
      const schedule = () => this.scheduleRefresh();
      const refs = [];
      try {
        if (app.metadataCache && typeof app.metadataCache.on === 'function') {
          refs.push(app.metadataCache.on('resolved', schedule));
        }
        if (app.vault && typeof app.vault.on === 'function') {
          refs.push(app.vault.on('create', schedule));
          refs.push(app.vault.on('delete', schedule));
          refs.push(app.vault.on('rename', schedule));
        }
      } catch (err) {
        /* vault may not be ready yet */
      }
      for (const ref of refs) {
        if (typeof this.registerEvent === 'function') {
          try {
            this.registerEvent(ref);
          } catch (err) {
            /* ignore */
          }
        }
      }
      try {
        if (app.workspace && typeof app.workspace.on === 'function') {
          const ref = app.workspace.on('css-change', () => {
            this.themeCache = null;
            this.draw();
          });
          if (typeof this.registerEvent === 'function') this.registerEvent(ref);
        }
      } catch (err) {
        /* ignore */
      }
    }

    scheduleRefresh() {
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = 0;
        this.refresh(true);
      }, DEBOUNCE_MS);
    }

    /* ---------------- layout pipeline ---------------- */

    filterOptions() {
      const preset = this.filter.preset;
      const custom = preset === 'custom';
      return {
        preset,
        timeField: this.filter.timeField,
        nowMs: Date.now(),
        fromMs: custom ? parseDateStart(this.filter.fromDate) : null,
        toMs: custom ? parseDateEnd(this.filter.toDate) : null,
        projects: this.filter.projects,
        includeHubId: this.requestedHubId
      };
    }

    refresh(animate) {
      const engine = this.layoutEngine;
      if (!engine || typeof engine.buildGraphTopology !== 'function') return;

      this.loadProjectPositions();
      const items = this.collectItems();
      if (this.presetHint && !this.presetHintApplied) {
        this.filter.preset = this.presetHint;
        this.presetHintApplied = true;
        this.syncControls();
      }

      let topology = null;
      try {
        topology = engine.buildGraphTopology(items, {
          preset: this.graphPreset,
          lang: this.lang,
          dbTasksByPath: this.dbTasksByPath,
          dbTasksById: this.dbTasksById
        });
      } catch (err) {
        topology = null;
      }
      if (!topology) return;
      this.topology = topology;
      this.syncControls();

      let filtered = null;
      try {
        filtered = engine.applyTimeFilter(topology, this.filterOptions());
      } catch (err) {
        filtered = null;
      }
      this.filtered = filtered;

      this.relayout(animate);
    }

    relayout(animate, { anchorProject = null } = {}) {
      const engine = this.layoutEngine;
      const topology = this.topology;
      if (!engine || !topology || typeof engine.computeLayout !== 'function') return;

      const width = this.width || 900;
      const height = this.height || 620;
      const previous = this.snapshotCurrentLayout();
      this.galaxyDragOffset = null;
      let next = null;
      try {
        next = engine.computeLayout(topology, this.filtered, {
          width, height, projectPositions: this.hasCustomProjectPositions() ? this.projectPositions : null, anchorProject
        });
      } catch (err) {
        next = null;
      }
      if (!next) return;
      if (!next.subGalaxies) next = { ...next, subGalaxies: subGalaxiesFor(next) };
      const prevSelectedId = this.selectedId;
      const prevFadingAnchorId = this.transition && this.transition.fadingAnchorId ? this.transition.fadingAnchorId : null;
      this.current = next;
      // A brand-new layout invalidates any in-flight drag physics.
      this.cancelPhysics();

      this.updateChrome();

      if (animate && previous && !this.reducedMotion()) {
        const fadingAnchorId = (prevSelectedId && !(next.nodes || {})[prevSelectedId])
          ? prevSelectedId
          : (prevFadingAnchorId && !(next.nodes || {})[prevFadingAnchorId] ? prevFadingAnchorId : null);
        this.startTransition(previous, next, fadingAnchorId);
      } else {
        this.cancelTransition();
        this.draw();
      }
      return next;
    }

    reducedMotion() {
      try {
        return this.motionPreference?.matches ?? (typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' && window.matchMedia(REDUCED_MOTION_QUERY).matches);
      } catch (err) {
        return false;
      }
    }

    updateChrome() {
      const table = this.strings();
      const topology = this.topology;
      const filtered = this.filtered;
      const layout = this.current;
      if (!layout) return;

      const total = topology && topology.nodes ? Object.keys(topology.nodes).length : 0;
      let visible = toIdList(filtered && filtered.visibleNodeIds).length;
      if (!visible) visible = Object.keys(layout.nodes || {}).length;

      if (this.countEl) {
        const template = table.nodeCount || '{visible}/{total}';
        this.countEl.textContent = template
          .replace('{visible}', String(visible))
          .replace('{total}', String(total));
      }

      // No dashboard node in v2: every layout node is a real (or virtual hub) card.
      let matchedCards = 0;
      for (const id of Object.keys(layout.nodes || {})) {
        if (layout.nodes[id]) matchedCards += 1;
      }
      if (this.emptyEl) this.emptyEl.hidden = matchedCards > 0;

      if (this.selectedId && !(layout.nodes || {})[this.selectedId]) this.selectedId = null;
    }

    /* ---------------- canvas sizing ---------------- */

    resize() {
      const canvas = this.canvas;
      const stage = this.stageEl || this.contentEl;
      if (!canvas || !stage) return;
      const width = Math.max(1, Math.round(stage.clientWidth || this.contentEl.clientWidth || 900));
      const height = Math.max(1, Math.round(stage.clientHeight || this.contentEl.clientHeight || 620));
      const dpr = clamp((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 1, MAX_DPR);

      const changed = width !== this.width || height !== this.height || dpr !== this.dpr;
      this.width = width;
      this.height = height;
      this.dpr = dpr;

      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = width + 'px';
      canvas.style.height = height + 'px';

      if (changed && this.current) {
        this.themeCache = null;
        this.relayout(false);
      } else {
        this.draw();
      }
    }

    /* ---------------- camera ---------------- */

    worldX(screenX) {
      return (screenX - this.width / 2) / this.camera.zoom + this.camera.x;
    }

    worldY(screenY) {
      return (screenY - this.height / 2) / this.camera.zoom + this.camera.y;
    }

    fitToBounds(bounds, animate) {
      if (!bounds) return;
      const width = this.width || 900;
      const height = this.height || 620;
      const padX = Math.min(80, width * 0.1);
      const padY = Math.min(80, height * 0.12);
      const cx = Number.isFinite(bounds.cx) ? bounds.cx : 0;
      const cy = Number.isFinite(bounds.cy) ? bounds.cy : 0;
      let halfX = Math.max(
        1,
        Math.abs((bounds.minX || 0) - cx),
        Math.abs((bounds.maxX || 0) - cx)
      );
      let halfY = Math.max(
        1,
        Math.abs((bounds.minY || 0) - cy),
        Math.abs((bounds.maxY || 0) - cy)
      );
      const belt = bounds === this.current?.bounds && this.inboxBelt();
      if (belt) {
        const k = belt.outerRy / Math.max(1, belt.outerRx);
        for (const node of Object.values(this.current.nodes)) {
          if (node.clusterId !== belt.id) continue;
          const orbit = Math.hypot(node.x - belt.cx, (node.y - belt.cy) / k);
          halfX = Math.max(halfX, Math.abs(belt.cx - cx) + orbit + node.r);
          halfY = Math.max(halfY, Math.abs(belt.cy - cy) + orbit * k + node.r);
        }
      }
      const availHalfW = Math.max(1, width / 2 - padX);
      const availHalfH = Math.max(1, height / 2 - padY);
      const fitZoom = Math.min(availHalfW / halfX, availHalfH / halfY);
      const minZoom = Math.min(ZOOM_MIN, Math.max(0.02, fitZoom));
      this.minZoom = minZoom;
      const zoom = clamp(fitZoom, minZoom, ZOOM_MAX);
      this.baseFitZoom = zoom;
      const target = {
        x: cx,
        y: cy,
        zoom
      };
      if (animate && !this.reducedMotion()) {
        this.animateCamera(target);
      } else {
        this.cancelCamera();
        this.camera = target;
        this.draw();
      }
    }

    animateCamera(target) {
      this.cancelCamera();
      const from = { x: this.camera.x, y: this.camera.y, zoom: this.camera.zoom };
      const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const raf = this.raf();
      const step = () => {
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const t = clamp((nowMs - started) / CAMERA_MS, 0, 1);
        const k = easeOut(t);
        this.camera = {
          x: lerp(from.x, target.x, k),
          y: lerp(from.y, target.y, k),
          zoom: lerp(from.zoom, target.zoom, k)
        };
        this.draw();
        if (t < 1) this.camRafId = raf(step);
        else this.camRafId = 0;
      };
      this.camRafId = raf(step);
    }

    cancelCamera() {
      if (this.camRafId) {
        const cancel = this.caf();
        cancel(this.camRafId);
        this.camRafId = 0;
      }
    }

    raf() {
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        return (cb) => window.requestAnimationFrame(cb);
      }
      return (cb) => setTimeout(() => cb(typeof performance !== 'undefined' ? performance.now() : Date.now()), 16);
    }

    caf() {
      if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        return (id) => window.cancelAnimationFrame(id);
      }
      return (id) => clearTimeout(id);
    }

    snapshotCurrentLayout() {
      const current = this.current;
      if (!current || !current.nodes) return null;
      if (!this.transition && !this.liveNodes && !this.galaxyDragOffset && !(this.beltAngle && this.inboxBelt())) return current;
      const built = this.buildPositions();
      const map = built.map || {};
      const styles = built.styles || {};
      const snapNodes = {};
      for (const id of Object.keys(map)) {
        const pos = map[id];
        const base = styles[id] || current.nodes[id];
        if (!pos || !base) continue;
        if ((pos.alpha === undefined ? 1 : pos.alpha) <= 0.01) continue;
        snapNodes[id] = Object.assign({}, base, {
          x: pos.x,
          y: pos.y,
          r: pos.r,
          alpha: pos.alpha === undefined ? 1 : pos.alpha
        });
      }
      const dashId = Object.keys(snapNodes).find((id) => snapNodes[id].kind === 'dashboard');
      const dashPos = dashId
        ? { x: snapNodes[dashId].x, y: snapNodes[dashId].y }
        : (current.dashboardPos || { x: 0, y: 0 });
      const renderedBelt = this.renderedInboxBelt();
      return {
        nodes: snapNodes,
        primaryEdges: this.blendedPrimaryEdges(),
        lateralEdges: this.blendedLateralEdges(),
        galaxies: (current.galaxies || []).map((galaxy) => galaxy.kind === 'inbox_belt' ? renderedBelt : galaxy),
        bounds: current.bounds,
        dashboardPos: dashPos
      };
    }

    blendedLateralEdges() {
      const layout = this.current;
      if (!layout) return [];
      const nextEdges = layout.lateralEdges || [];
      if (!this.transition || !this.transition.prev || this.transition.t >= 1) {
        return nextEdges;
      }
      const t = clamp(this.transition.t, 0, 1);
      const prevEdges = this.transition.prev.lateralEdges || [];
      const edgeKey = (e) => e.source + '->' + e.target + '|' + (e.relation || '');
      const prevByKey = new Map();
      for (const e of prevEdges) prevByKey.set(edgeKey(e), e);
      const seen = new Set();
      const merged = [];
      for (const e of nextEdges) {
        const key = edgeKey(e);
        seen.add(key);
        const prev = prevByKey.get(key);
        const prevFade = prev ? (Number.isFinite(prev.fade) ? prev.fade : 1) : 0;
        merged.push({
          source: e.source,
          target: e.target,
          relation: e.relation,
          fade: lerp(prevFade, 1, t)
        });
      }
      for (const e of prevEdges) {
        const key = edgeKey(e);
        if (seen.has(key)) continue;
        const prevFade = Number.isFinite(e.fade) ? e.fade : 1;
        merged.push({
          source: e.source,
          target: e.target,
          relation: e.relation,
          fade: lerp(prevFade, 0, t)
        });
      }
      return merged;
    }

    blendedPrimaryEdges() {
      const layout = this.current;
      if (!layout) return [];
      const nextEdges = layout.primaryEdges || [];
      if (!this.transition || !this.transition.prev || this.transition.t >= 1) {
        return nextEdges;
      }
      const t = clamp(this.transition.t, 0, 1);
      const prevEdges = this.transition.prev.primaryEdges || [];
      const prevByKey = new Map();
      for (const e of prevEdges) prevByKey.set(e.source + '->' + e.target, e);
      const seen = new Set();
      const merged = [];
      for (const e of nextEdges) {
        const key = e.source + '->' + e.target;
        seen.add(key);
        const prev = prevByKey.get(key);
        const nextW = Number.isFinite(e.width) ? e.width : 1;
        const prevW = prev && Number.isFinite(prev.width) ? prev.width : nextW;
        const prevFade = prev ? (Number.isFinite(prev.fade) ? prev.fade : 1) : 0;
        merged.push({
          source: e.source,
          target: e.target,
          bridge: e.bridge,
          width: lerp(prevW, nextW, t),
          fade: lerp(prevFade, 1, t)
        });
      }
      for (const e of prevEdges) {
        const key = e.source + '->' + e.target;
        if (seen.has(key)) continue;
        const prevFade = Number.isFinite(e.fade) ? e.fade : 1;
        merged.push({
          source: e.source,
          target: e.target,
          bridge: e.bridge,
          width: Number.isFinite(e.width) ? e.width : 1,
          fade: lerp(prevFade, 0, t)
        });
      }
      return merged;
    }

    startTransition(previous, next, fadingAnchorId = null) {
      this.cancelTransition();
      if (!previous || !previous.nodes) {
        this.draw();
        return;
      }
      const raf = this.raf();
      const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const belt = this.inboxBelt(next);
      if (belt && this.beltAngle) {
        const nodes = { ...next.nodes };
        for (const [id, node] of Object.entries(next.nodes)) {
          if (node.clusterId !== belt.id) continue;
          nodes[id] = { ...node, ...rotateBeltPosition(node.x, node.y, belt, this.beltAngle) };
        }
        next = { ...next, nodes };
      }
      this.transition = { prev: previous, next, t: 0, fadingAnchorId };
      this.draw();
      const step = () => {
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const raw = clamp((nowMs - started) / TRANSITION_MS, 0, 1);
        this.transition.t = easeInOut(raw);
        if (raw < 1) {
          this.rafId = raf(step);
        } else {
          this.rafId = 0;
          this.transition = null;
        }
        this.draw();
      };
      this.rafId = raf(step);
    }

    cancelTransition() {
      if (this.rafId) {
        const cancel = this.caf();
        cancel(this.rafId);
        this.rafId = 0;
      }
      this.transition = null;
    }

    /* ---------------- live drag physics (v2) ---------------- */

    /** Seeds `liveNodes` from the current layout so physics can take over. */
    ensureLiveNodes() {
      const layout = this.current;
      if (!layout || !layout.nodes) return null;
      const live = this.liveNodes || {};
      const belt = this.inboxBelt();
      const { map } = this.buildPositions();
      for (const id of Object.keys(layout.nodes)) {
        const node = layout.nodes[id];
        if (!node || live[id]) continue;
        const home = belt && node.clusterId === belt.id && this.beltAngle
          ? rotateBeltPosition(node.x, node.y, belt, this.beltAngle)
          : node;
        const x = Number.isFinite(home.x) ? home.x : 0;
        const y = Number.isFinite(home.y) ? home.y : 0;
        live[id] = {
          id,
          x: map[id]?.x ?? x,
          y: map[id]?.y ?? y,
          vx: 0,
          vy: 0,
          homeX: x,
          homeY: y,
          r: Number.isFinite(node.r) ? node.r : 5,
          clusterId: node.clusterId || null
        };
      }
      this.liveNodes = live;
      return live;
    }

    startPhysicsLoop() {
      if (this.physicsRafId) return;
      const engine = this.layoutEngine;
      if (!engine || typeof engine.stepLivePhysics !== 'function') return;
      if (!this.liveNodes || !Object.keys(this.liveNodes).length) return;
      const raf = this.raf();
      const layout = this.current;
      const edges = layout && layout.primaryEdges ? layout.primaryEdges : [];
      const belt = this.inboxBelt();
      // Safety valve: a never-settling engine must not spin a RAF forever.
      let frames = 0;
      let restore = null;
      let restoreStart = 0;
      const step = (nowMs) => {
        this.physicsRafId = 0;
        const live = this.liveNodes;
        if (!live) return;
        const pinned = this.pinnedId && live[this.pinnedId] ? {
          pinnedId: this.pinnedId,
          pinnedX: this.pinnedX,
          pinnedY: this.pinnedY
        } : {};
        if (pinned.pinnedId) restore = null;
        if (!restore) {
          const expired = ++frames > PHYSICS_MAX_FRAMES;
          if (expired && pinned.pinnedId) return;
          let result = null;
          if (!expired) {
            try {
              result = engine.stepLivePhysics(live, edges, pinned);
            } catch (err) {
              result = null;
            }
          }
          const settled = !result || result.settled === true || (Number.isFinite(result.energy) && result.energy < 0.02);
          if (settled && !pinned.pinnedId) {
            const restoreAll = belt && live[this.physicsDragId]?.clusterId === belt.id;
            restore = belt ? Object.values(live)
              .filter((node) => restoreAll || node.clusterId === belt.id)
              .map((node) => ({ node, x: node.x, y: node.y })) : [];
            restoreStart = nowMs;
            this.physicsDragId = null;
          }
        }
        if (restore) {
          // Return to the paused orbit before handing its positions back to the ambient loop.
          const t = !restore.length || this.reducedMotion()
            ? 1 : easeInOut(clamp((nowMs - restoreStart) / BELT_EASE_MS, 0, 1));
          for (const { node, x, y } of restore) {
            node.x = lerp(x, node.homeX, t);
            node.y = lerp(y, node.homeY, t);
            if (t === 1) delete live[node.id];
          }
          if (t === 1) {
            if (!Object.keys(live).length) this.liveNodes = null;
            this.draw();
            return;
          }
        }
        this.draw();
        this.physicsRafId = raf(step);
      };
      this.physicsRafId = raf(step);
    }

    cancelPhysics() {
      this.galaxyDragOffset = null;
      if (this.drag?.mode === 'galaxy') this.drag = null;
      if (this.physicsRafId) {
        const cancel = this.caf();
        cancel(this.physicsRafId);
        this.physicsRafId = 0;
      }
      this.liveNodes = null;
      this.physicsDragId = null;
      this.pinnedId = null;
      this.pinnedX = 0;
      this.pinnedY = 0;
    }

    inboxBelt(layout = this.current) {
      return layout?.galaxies?.find((galaxy) => galaxy.kind === 'inbox_belt');
    }

    renderedInboxBelt() {
      const belt = this.inboxBelt();
      const transition = this.transition;
      const previous = belt && transition && this.inboxBelt(transition.prev);
      if (!previous || transition.t >= 1) return belt;
      const rendered = { ...belt };
      for (const key of ['cx', 'cy', 'innerRx', 'innerRy', 'outerRx', 'outerRy']) {
        rendered[key] = lerp(previous[key], belt[key], transition.t);
      }
      return rendered;
    }

    documentHidden() {
      return (this.filterDocument || (typeof document !== 'undefined' ? document : null))?.hidden === true;
    }

    tickBelt(nowMs, belt) {
      const dtSec = this.beltLastTickMs ? clamp((nowMs - this.beltLastTickMs) / 1000, 0, 0.1) : 0;
      this.beltLastTickMs = nowMs;
      if (!belt) return;
      const onBelt = (id) => id && this.current.nodes[id]?.clusterId === belt.id;
      const dragging = this.drag?.mode === 'galaxy' || onBelt(this.drag?.dragNodeId);
      const live = this.liveNodes && Object.values(this.liveNodes).some((node) => node.clusterId === belt.id);
      const transitioning = this.transition && this.transition.t < 1;
      const target = dragging || live || transitioning || onBelt(this.hoveredId) || onBelt(this.selectedId) ? 0 : 1;
      const blend = 1 - Math.exp(-3 * dtSec * 1000 / BELT_EASE_MS);
      this.beltSpeedFactor = lerp(this.beltSpeedFactor, target, blend);
      if (Math.abs(this.beltSpeedFactor - target) < 0.001) this.beltSpeedFactor = target;
      if (!live && !transitioning) {
        this.beltAngle = (this.beltAngle + BELT_OMEGA * this.beltSpeedFactor * dtSec) % TAU;
      }
    }

    /** Lightweight ambient pulse for breathing `in_progress` rings. */
    hasPulsingNodes() {
      const map = this.posMap || {};
      const styles = this.styleNodes || {};
      for (const id of Object.keys(map)) {
        const node = styles[id];
        if (!node) continue;
        if (node.status !== 'in_progress' && node.status !== 'running') continue;
        const alpha = map[id] && map[id].alpha === undefined ? 1 : (map[id] ? map[id].alpha : 0);
        if (alpha > 0.05) return true;
      }
      return false;
    }

    startPulseLoop() {
      if (this.pulseActive || !this.canvas) return;
      if (this.documentHidden() || this.reducedMotion()) {
        this.beltSpeedFactor = 0;
        return;
      }
      if (!this.inboxBelt() && !this.hasPulsingNodes()) return;
      const raf = this.raf();
      this.pulseActive = true;
      const step = (nowMs) => {
        this.pulseRafId = 0;
        if (!this.pulseActive || !this.canvas) return;
        if (this.documentHidden() || this.reducedMotion()) {
          this.beltSpeedFactor = 0;
          this.cancelPulse();
          return;
        }
        const belt = this.inboxBelt();
        if (!belt && !this.hasPulsingNodes()) {
          this.cancelPulse();
          return;
        }
        const previousAngle = this.beltAngle;
        this.tickBelt(nowMs, belt);
        if (!belt || this.beltAngle !== previousAngle || this.hasPulsingNodes()) this.draw();
        if (this.pulseActive) this.pulseRafId = raf(step);
      };
      this.pulseRafId = raf(step);
    }

    cancelPulse() {
      this.pulseActive = false;
      this.beltLastTickMs = 0;
      if (this.pulseRafId) {
        const cancel = this.caf();
        cancel(this.pulseRafId);
        this.pulseRafId = 0;
      }
    }

    /* ---------------- interaction ---------------- */

    localPoint(event) {
      const canvas = this.canvas;
      if (!canvas) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    onWheel(event) {
      if (!this.canvas) return;
      event.preventDefault();
      const point = this.localPoint(event);
      const wx = this.worldX(point.x);
      const wy = this.worldY(point.y);
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1;
      const factor = Math.exp(-event.deltaY * unit * 0.0016);
      const minZoom = Math.min(ZOOM_MIN, this.minZoom || ZOOM_MIN, this.camera.zoom || ZOOM_MIN);
      const zoom = clamp(this.camera.zoom * factor, minZoom, ZOOM_MAX);
      this.camera.zoom = zoom;
      this.camera.x = wx - (point.x - this.width / 2) / zoom;
      this.camera.y = wy - (point.y - this.height / 2) / zoom;
      this.draw();
    }

    onPointerDown(event) {
      if (event.button !== 0 || !this.canvas || this.drag) return;
      const point = this.localPoint(event);
      const hit = this.nodeAt(point.x, point.y);
      const draggableHit = hit && this.current && this.current.nodes && this.current.nodes[hit.id] ? hit : null;
      const hub = draggableHit?.kind === 'project_hub' ? draggableHit : null;
      const hitPos = hub && this.posMap[hub.id];
      this.drag = {
        startX: point.x,
        startY: point.y,
        lastX: point.x,
        lastY: point.y,
        moved: 0,
        id: event.pointerId,
        mode: null,
        hitId: draggableHit?.id ?? null,
        dragNodeId: hub ? null : draggableHit?.id ?? null,
        galaxyId: hub?.id ?? null,
        projectName: hub?.project ?? null,
        startWorldX: this.worldX(point.x),
        startWorldY: this.worldY(point.y),
        originX: hitPos?.x,
        originY: hitPos?.y,
        galaxyStartPositions: hub ? this.posMap : null
      };
      this.pointerId = event.pointerId;
      try {
        this.canvas.setPointerCapture(event.pointerId);
      } catch (err) {
        /* ignore */
      }
      this.canvas.style.cursor = hit ? 'grab' : 'grabbing';
    }

    onPointerMove(event) {
      if (!this.canvas) return;
      const point = this.localPoint(event);
      if (this.drag && this.drag.id === event.pointerId) {
        const dx = point.x - this.drag.lastX;
        const dy = point.y - this.drag.lastY;
        this.drag.lastX = point.x;
        this.drag.lastY = point.y;
        this.drag.moved += Math.abs(dx) + Math.abs(dy);

        if (this.drag.galaxyId) {
          if (Math.hypot(point.x - this.drag.startX, point.y - this.drag.startY) > 4 || this.drag.mode === 'galaxy') {
            if (this.drag.mode !== 'galaxy') {
              this.cancelCamera();
              this.cancelPhysics();
              this.drag.mode = 'galaxy';
            }
            this.galaxyDragOffset = {
              clusterId: this.drag.galaxyId,
              dx: this.worldX(point.x) - this.drag.startWorldX,
              dy: this.worldY(point.y) - this.drag.startWorldY
            };
            this.canvas.style.cursor = 'grabbing';
            this.draw();
          }
          return;
        }

        // Node grab: never pan the camera while pointer started on a node.
        if (this.drag.dragNodeId) {
          if (this.drag.moved > 4) {
            this.cancelCamera();
            if (this.transition || this.drag.mode !== 'node' || !this.liveNodes) {
              const snap = this.transition && this.snapshotCurrentLayout();
              this.cancelTransition();
              const live = this.ensureLiveNodes();
              for (const [id, pos] of Object.entries(snap?.nodes || {})) {
                if (!live?.[id]) continue;
                live[id].x = pos.x;
                live[id].y = pos.y;
              }
            }
            this.drag.mode = 'node';
            this.pinnedId = this.drag.dragNodeId;
            this.physicsDragId = this.pinnedId;
            this.pinnedX = this.worldX(point.x);
            this.pinnedY = this.worldY(point.y);
            const live = this.liveNodes && this.liveNodes[this.pinnedId];
            if (live) {
              live.x = this.pinnedX;
              live.y = this.pinnedY;
              live.vx = 0;
              live.vy = 0;
            }
            this.startPhysicsLoop();
            this.canvas.style.cursor = 'grabbing';
            this.draw();
          }
          return;
        }

        if (this.drag.moved > 0.5) {
          this.cancelCamera();
          this.camera.x -= dx / this.camera.zoom;
          this.camera.y -= dy / this.camera.zoom;
          this.draw();
        }
        return;
      }
      const id = this.hitTest(point.x, point.y);
      const nextHover = id || null;
      const changed = nextHover !== this.hoveredId;
      this.hoveredId = nextHover;
      this.canvas.style.cursor = nextHover ? 'pointer' : 'grab';
      if (changed) this.draw();
    }

    onPointerUp(event) {
      if (!this.canvas || (this.pointerId !== null && event.pointerId !== this.pointerId)) return;
      const drag = this.drag;
      try {
        if (this.pointerId !== null) this.canvas.releasePointerCapture(this.pointerId);
      } catch (err) {
        /* ignore */
      }
      this.pointerId = null;
      this.canvas.style.cursor = this.hoveredId ? 'pointer' : 'grab';
      const offset = this.galaxyDragOffset;
      if (drag?.mode === 'galaxy' && offset && event.type !== 'pointercancel') {
        const { projectName, originX, originY } = drag;
        this.loadProjectPositions();
        const previousPositions = { ...this.projectPositions };
        const round1 = (value) => Math.round(value * 10) / 10;
        this.rememberVisibleProjectPositions(this.current);
        this.projectPositions = {
          ...this.projectPositions,
          [projectName]: { x: round1(originX + offset.dx), y: round1(originY + offset.dy) }
        };
        // Relayout captures the dragged frame before releasing the offset.
        const resolved = this.relayout(true, { anchorProject: projectName });
        if (resolved) {
          this.rememberVisibleProjectPositions(resolved);
          this.saveProjectPositions();
          this.syncControls();
        } else {
          this.projectPositions = previousPositions;
          this.draw();
        }
        this.drag = null;
        return;
      }
      this.drag = null;
      this.galaxyDragOffset = null;
      if (!drag) return;
      if (drag.mode === 'galaxy') {
        this.draw();
        return;
      }

      if (drag.mode === 'node') {
        // Release the pin; physics keeps running until the graph settles.
        this.pinnedId = null;
        this.pinnedX = 0;
        this.pinnedY = 0;
        this.startPhysicsLoop();
        return;
      }
      const point = this.localPoint(event);
      if (event.type === 'pointercancel' || drag.moved > 4 ||
          Math.hypot(point.x - drag.startX, point.y - drag.startY) > 4) return;
      const id = this.hitTest(point.x, point.y);
      if (!id) {
        this.selectedId = null;
        this.draw();
        return;
      }
      const node = this.nodeById(id);
      if (id !== drag.hitId || !node || node.virtual || !node.path) return;
      const newTab = Boolean(event.ctrlKey || event.metaKey);
      const at = event.timeStamp ?? performance.now();
      if (this.lastNoteClick?.id === id && this.lastNoteClick.newTab === newTab && at - this.lastNoteClick.at < 400) return;
      this.lastNoteClick = { id, at, newTab };
      void this.openNote(node, newTab);
    }

    rememberVisibleProjectPositions(layout) {
      const visible = (layout?.galaxies || []).filter((galaxy) => galaxy.kind === 'project');
      this.projectPositions = {
        ...this.projectPositions,
        ...Object.fromEntries(visible.map(({ project, cx, cy }) => [project, { x: cx, y: cy }]))
      };
    }

    onPointerLeave() {
      if (this.drag) return;
      if (this.hoveredId === null) return;
      this.hoveredId = null;
      if (this.canvas) this.canvas.style.cursor = 'grab';
      this.draw();
    }

    nodeById(id) {
      const layout = this.current;
      if (!layout || !layout.nodes) return null;
      return layout.nodes[id] || null;
    }

    hitTest(screenX, screenY) {
      const map = this.posMap || {};
      const zoom = this.camera.zoom;
      const wx = this.worldX(screenX);
      const wy = this.worldY(screenY);
      const tolerance = 4 / zoom;
      let best = null;
      let bestDistance = Infinity;
      for (const id of Object.keys(map)) {
        const pos = map[id];
        if (!pos) continue;
        if ((pos.alpha === undefined ? 1 : pos.alpha) <= 0.05) continue;
        const radius = Math.max(2.5, pos.r || 0) + tolerance;
        const dx = wx - pos.x;
        const dy = wy - pos.y;
        const distance = Math.sqrt(dx * dx + dy * dy);
        if (distance <= radius && distance < bestDistance) {
          bestDistance = distance;
          best = id;
        }
      }
      return best;
    }

    /** Hit test returning the resolved style node (or null) for dragging. */
    nodeAt(screenX, screenY) {
      const id = this.hitTest(screenX, screenY);
      if (!id) return null;
      const node = (this.styleNodes && this.styleNodes[id]) || this.nodeById(id);
      if (!node) return null;
      return Object.assign({ id }, node);
    }

    async openNote(node, newTab = false) {
      const app = this.app;
      if (!app || !node || !node.path) return;
      const target = app.vault.getAbstractFileByPath(node.path);
      if (!(target instanceof TFile) || target.extension !== 'md') {
        if (typeof Notice === 'function') {
          new Notice(this.lang === 'en' ? 'Note not found: ' + node.path : '未找到笔记：' + node.path);
        }
        return;
      }
      const ws = app.workspace;
      let leaf = null;
      try {
        const documents = typeof this.plugin.rootDocuments === 'function' ? this.plugin.rootDocuments() : [];
        leaf = !newTab && (documents || []).find((candidate) => {
          const state = candidate.getViewState ? candidate.getViewState() : null;
          return state && state.state && state.state.file === node.path;
        }) || null;
        if (!leaf) {
          const home = typeof this.plugin.documentLeaf === 'function' ? this.plugin.documentLeaf() : null;
          if (home && ws.setActiveLeaf) ws.setActiveLeaf(home, { focus: false });
          leaf = ws.getLeaf('tab');
        }
      } catch (err) {
        leaf = null;
      }
      if (!leaf) return;
      await leaf.openFile(target, { active: true, eState: { scroll: 0 } });
      if (ws.revealLeaf) await ws.revealLeaf(leaf);
    }

    /* ---------------- theme ---------------- */

    theme() {
      return this.themeCache ||= readGraphTheme(this.contentEl);
    }

    /* ---------------- focus set ---------------- */

    focusSetFor() {
      this.focusAncestors.clear();
      this.focusDirectChildren.clear();
      const roots = [];
      if (this.hoveredId) roots.push(this.hoveredId);
      if (this.selectedId && this.selectedId !== this.hoveredId) roots.push(this.selectedId);
      if (!roots.length) return null;
      const layout = this.current;
      if (!layout) return null;

      const { parentOf, childrenOf } = indexPrimaryEdges(layout.primaryEdges);
      const set = subtreeIds(childrenOf, roots);
      for (const root of roots) {
        for (const child of childrenOf.get(root) || []) this.focusDirectChildren.add(child);
        for (const edge of layout.lateralEdges || []) {
          if (edge.source === root) set.add(edge.target);
          if (edge.target === root) set.add(edge.source);
        }
        let cursor = root;
        const guard = new Set([root]);
        while (parentOf.has(cursor)) {
          const parent = parentOf.get(cursor);
          if (guard.has(parent)) break;
          guard.add(parent);
          set.add(parent);
          this.focusAncestors.add(parent);
          const kind = layout.nodes?.[parent]?.kind;
          if (kind === 'project_hub' || kind === 'dashboard') break;
          cursor = parent;
        }
      }
      return set;
    }

    /* ---------------- rendering ---------------- */

    buildPositions() {
      const layout = this.current;
      if (!layout || !layout.nodes) return { map: {}, styles: {} };
      const prevNodes = this.transition && this.transition.prev && this.transition.prev.nodes
        ? this.transition.prev.nodes
        : {};
      const styles = Object.assign({}, prevNodes, layout.nodes);

      const transitioning = this.transition && this.transition.t < 1;
      let map = {};
      if (transitioning && this.transition.prev &&
          typeof this.layoutEngine.interpolateLayouts === 'function') {
        try {
          map = this.layoutEngine.interpolateLayouts(this.transition.prev, this.transition.next || layout, this.transition.t) || {};
        } catch (err) {
          map = {};
        }
      }
      if (!map || !Object.keys(map).length) {
        map = {};
        for (const id of Object.keys(layout.nodes)) {
          const node = layout.nodes[id];
          map[id] = { x: node.x, y: node.y, r: node.r, alpha: 1 };
        }
      }

      const belt = !transitioning && this.beltAngle && this.inboxBelt();
      if (!transitioning && (belt || this.liveNodes)) {
        for (const [id, pos] of Object.entries(map)) {
          const live = this.liveNodes?.[id];
          if (live) {
            pos.x = live.x;
            pos.y = live.y;
          } else if (belt && styles[id]?.clusterId === belt.id) {
            Object.assign(pos, rotateBeltPosition(pos.x, pos.y, belt, this.beltAngle));
          }
        }
      }
      const offset = this.galaxyDragOffset;
      if (offset) {
        for (const [id, pos] of Object.entries(map)) {
          if (styles[id]?.clusterId !== offset.clusterId) continue;
          const start = this.drag?.galaxyStartPositions?.[id] || pos;
          pos.x = start.x + offset.dx;
          pos.y = start.y + offset.dy;
        }
      }
      return { map, styles };
    }

    draw() {
      const canvas = this.canvas;
      if (!canvas || !this.width || !this.height) return;
      const ctx = canvas.getContext ? canvas.getContext('2d') : null;
      if (!ctx) return;

      const built = this.buildPositions();
      this.posMap = built.map;
      this.styleNodes = built.styles;
      const map = built.map;
      const styles = built.styles;
      const layout = this.current;
      const theme = this.theme();
      const zoom = this.camera.zoom;
      const dpr = this.dpr || 1;

      this.focusSet = this.focusSetFor();
      const focus = this.focusSet;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = theme.bg;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.translate(this.width / 2, this.height / 2);
      ctx.scale(zoom, zoom);
      ctx.translate(-this.camera.x, -this.camera.y);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      if (!layout) return;

      this.drawGalaxies(ctx, theme);
      this.drawSubGalaxies(ctx, map, theme, zoom);
      this.drawPrimaryEdges(ctx, map, theme, focus, zoom);
      this.drawLateralEdges(ctx, map, theme, zoom);
      this.drawNodes(ctx, map, styles, theme, focus, zoom);

      // Labels are painted in SCREEN space so glyphs stay razor sharp and never
      // scale up when zoomed out.
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      this.drawLabels(ctx, map, styles, theme, focus, zoom);

      this.startPulseLoop();
    }

    /**
     * Soft borderless radial nebula behind each galaxy. Zero hard strokes: the
     * glow only tints the background so project clusters read as star systems.
     */
    drawGalaxies(ctx, theme) {
      const layout = this.current;
      if (!layout) return;
      const galaxies = layout.galaxies || [];
      if (!galaxies.length) return;
      const map = this.posMap || {};
      const dark = theme.dark !== false;
      const belt = this.renderedInboxBelt();
      if (belt) this.drawInboxBelt(ctx, belt, dark);
      for (const g of galaxies) {
        if (!g || g.kind === 'inbox_belt') continue;
        const hub = g.hubId ? map[g.hubId] : null;
        const offset = this.galaxyDragOffset?.clusterId === g.hubId ? this.galaxyDragOffset : null;
        const gx = hub && Number.isFinite(hub.x) ? hub.x : (Number.isFinite(g.cx) ? g.cx : 0) + (offset?.dx ?? 0);
        const gy = hub && Number.isFinite(hub.y) ? hub.y : (Number.isFinite(g.cy) ? g.cy : 0) + (offset?.dy ?? 0);
        const outer = Math.max(48, (Number.isFinite(g.radius) ? g.radius : 80) * 1.18);
        const isProject = g.kind === 'project';
        const color = g.color || theme.accent;
        const stops = dark
          ? [[0, isProject ? 0.11 : 0.055], [0.55, 0.04], [1, 0]]
          : [[0, isProject ? 0.085 : 0.045], [1, 0]];
        ctx.globalAlpha = 1;
        ctx.setLineDash([]);
        paintGraphGlow(ctx, gx, gy, outer, color, stops);
      }
      ctx.globalAlpha = 1;
    }

    drawInboxBelt(ctx, belt, dark) {
      const { cx, cy, color, innerRx, outerRx, outerRy } = belt;
      const outer = outerRx * 1.12;
      const clear = withAlpha(color, 0);
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, outerRy / Math.max(1, outerRx));
      const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, outer);
      gradient.addColorStop(0, clear);
      gradient.addColorStop(0.85 * innerRx / outer, clear);
      gradient.addColorStop((innerRx + outerRx) / (2 * outer), withAlpha(color, dark ? 0.055 : 0.045));
      gradient.addColorStop(1, clear);
      ctx.globalAlpha = 1;
      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.arc(0, 0, outer, 0, TAU);
      ctx.fill();
      ctx.restore();
    }

    drawSubGalaxies(ctx, map, theme, zoom) {
      const relZoom = zoom / Math.max(0.005, this.baseFitZoom || 1);
      const sgFade = smoothstep(1.1, 1.55, relZoom);
      if (sgFade <= 0.02 || !this.current) return;

      for (const sg of this.current.subGalaxies || []) {
        const anchor = map[sg.id];
        const offset = this.galaxyDragOffset?.clusterId === sg.hubId ? this.galaxyDragOffset : null;
        const x = anchor && Number.isFinite(anchor.x) ? anchor.x : sg.cx + (offset?.dx ?? 0);
        const y = anchor && Number.isFinite(anchor.y) ? anchor.y : sg.cy + (offset?.dy ?? 0);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const outerR = Math.max(24, (sg.radius || 32) * 1.12);
        const color = sg.color || theme.accent;
        const gradient = ctx.createRadialGradient(x, y, 0, x, y, outerR);
        gradient.addColorStop(0, withAlpha(color, (theme.dark ? 0.06 : 0.045) * sgFade));
        gradient.addColorStop(1, withAlpha(color, 0));
        ctx.fillStyle = gradient;
        ctx.beginPath();
        ctx.arc(x, y, outerR, 0, TAU);
        ctx.fill();
      }
    }

    drawPrimaryEdges(ctx, map, theme, focus, zoom) {
      const layout = this.current;
      if (!layout) return;
      const styles = this.styleNodes || {};
      const lineScale = Math.sqrt(Math.max(0.5, zoom));
      for (const edge of this.blendedPrimaryEdges()) {
        const a = map[edge.source];
        const b = map[edge.target];
        if (!a || !b) continue;
        const alphaA = a.alpha === undefined ? 1 : a.alpha;
        const alphaB = b.alpha === undefined ? 1 : b.alpha;
        const fade = edge.fade === undefined ? 1 : edge.fade;
        const edgeAlpha = Math.min(alphaA, alphaB) * fade;
        if (edgeAlpha <= 0.03) continue;

        const focused = Boolean(focus && focus.has(edge.source) && focus.has(edge.target));
        const dim = focus && !focused;
        // Delicate starlight: quiet at rest, bright when both endpoints are in focus.
        const parentNode = styles[edge.source] || {};
        const hubEdge = parentNode.kind === 'project_hub';
        const base = hubEdge
          ? (focused ? 0.88 : (edge.bridge ? 0.36 : 0.50))
          : (focused ? 0.86 : (edge.bridge ? 0.30 : 0.34));
        ctx.globalAlpha = edgeAlpha * base * (dim ? 0.16 : 1);
        const parentColor = parentNode.color || theme.accent;
        if (edge.bridge) {
          ctx.strokeStyle = withAlpha(theme.accent, 0.55);
          ctx.setLineDash([5, 4]);
        } else {
          let stroke = null;
          try {
            stroke = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
          } catch (err) {
            stroke = null;
          }
          if (stroke) {
            stroke.addColorStop(0, withAlpha(parentColor, 0.55));
            stroke.addColorStop(1, withAlpha(theme.border, 0.55));
            ctx.strokeStyle = stroke;
          } else {
            ctx.strokeStyle = withAlpha(theme.border, 0.7);
          }
          ctx.setLineDash([]);
        }
        const lineWidth = Math.max(0.65 / zoom, Math.min(2.6, Number.isFinite(edge.width) ? edge.width : 1) / lineScale);
        ctx.lineWidth = lineWidth * (hubEdge ? 1 : 0.82);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }

    drawLateralEdges(ctx, map, theme, zoom) {
      const layout = this.current;
      if (!layout) return;
      const anchors = [this.hoveredId, this.selectedId].filter(Boolean);
      const fadingAnchor = this.transition && this.transition.fadingAnchorId ? this.transition.fadingAnchorId : null;
      if (!anchors.length && !fadingAnchor) return;
      for (const edge of this.blendedLateralEdges()) {
        const incidentActive = anchors.indexOf(edge.source) >= 0 || anchors.indexOf(edge.target) >= 0;
        const incidentFading = fadingAnchor && (edge.source === fadingAnchor || edge.target === fadingAnchor);
        if (!incidentActive && !incidentFading) continue;
        const a = map[edge.source];
        const b = map[edge.target];
        if (!a || !b) continue;
        const fade = edge.fade === undefined ? 1 : edge.fade;
        const alpha = Math.min(a.alpha === undefined ? 1 : a.alpha, b.alpha === undefined ? 1 : b.alpha) * fade;
        if (alpha <= 0.03) continue;

        ctx.globalAlpha = alpha * 0.85;
        ctx.strokeStyle = withAlpha(theme.accent, 0.72);
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1.2 / zoom;
        const { cx, cy } = traceGraphArc(ctx, a, b);
        ctx.stroke();
        ctx.setLineDash([]);

        // Directional arrowhead at the target end.
        const angle = Math.atan2(b.y - cy, b.x - cx);
        const size = 7 / zoom;
        ctx.globalAlpha = alpha * 0.9;
        ctx.fillStyle = withAlpha(theme.accent, 0.85);
        ctx.beginPath();
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x - Math.cos(angle - 0.42) * size, b.y - Math.sin(angle - 0.42) * size);
        ctx.lineTo(b.x - Math.cos(angle + 0.42) * size, b.y - Math.sin(angle + 0.42) * size);
        ctx.closePath();
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    drawNodes(ctx, map, styles, theme, focus, zoom) {
      const reduced = this.reducedMotion();
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const pulse = reduced ? 0.5 : (0.5 + 0.5 * Math.sin(now * 0.003));
      for (const id of Object.keys(map)) {
        const pos = map[id];
        const node = styles[id];
        if (!pos || !node) continue;
        const alpha = pos.alpha === undefined ? 1 : pos.alpha;
        if (alpha <= 0.02) continue;

        const r = Math.max(2.5, pos.r || node.r || 5);
        const color = node.color || theme.accent;
        const dim = focus && !focus.has(id);
        const baseAlpha = alpha * (dim ? 0.42 : 1) * (node.status === 'closed' ? CLOSED_ALPHA : 1);

        // Project hubs: soft double radial star glow (translucent halo + crisp core).
        // `dashboard` is only a legacy v1 fallback; v2 has no dashboard node.
        if (node.kind === 'project_hub' || node.kind === 'dashboard') {
          let halo = null;
          try {
            halo = ctx.createRadialGradient(pos.x, pos.y, r * 0.4, pos.x, pos.y, Math.max(r * 1.85, r + 1));
          } catch (err) {
            halo = null;
          }
          if (halo) {
            halo.addColorStop(0, withAlpha(color, 0.34));
            halo.addColorStop(0.55, withAlpha(color, 0.12));
            halo.addColorStop(1, withAlpha(color, 0));
            ctx.globalAlpha = baseAlpha;
            ctx.fillStyle = halo;
            ctx.beginPath();
            ctx.arc(pos.x, pos.y, Math.max(r * 1.85, r + 1), 0, TAU);
            ctx.fill();
          }
          ctx.globalAlpha = baseAlpha * 0.55;
          ctx.strokeStyle = withAlpha(color, 0.45);
          ctx.lineWidth = 1.1 / zoom;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, r * 1.35, 0, TAU);
          ctx.stroke();
        }

        // In-progress / running: gentle breathing outer ring.
        if (node.status === 'in_progress' || node.status === 'running') {
          const breath = 2.6 + 2.4 * pulse;
          ctx.globalAlpha = baseAlpha * (0.28 + 0.34 * pulse);
          strokeGraphRing(ctx, pos.x, pos.y, r + breath / zoom,
            withAlpha(color, 0.4 + 0.3 * pulse), (3.2 + 1.4 * pulse) / zoom);
        }

        // Node body.
        ctx.globalAlpha = node.bridge ? baseAlpha * 0.22 : baseAlpha;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, r, 0, TAU);
        ctx.fill();

        ctx.globalAlpha = baseAlpha;
        ctx.strokeStyle = withAlpha(theme.bg, 0.55);
        ctx.lineWidth = 1 / zoom;
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, r, 0, TAU);
        ctx.stroke();

        // Bridge: dashed outer ring.
        if (node.bridge) {
          ctx.globalAlpha = baseAlpha * 0.9;
          ctx.strokeStyle = withAlpha(color, 0.8);
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1.2 / zoom;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, r + 3 / zoom, 0, TAU);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Hard failure states get a crisp red ring.
        if (node.status === 'blocked' || node.status === 'failed' ||
            node.status === 'orphaned' || node.status === 'needs_reassignment') {
          ctx.globalAlpha = Math.max(baseAlpha, 0.9);
          ctx.strokeStyle = '#E06C75';
          ctx.lineWidth = 1.8 / zoom;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, r + 1.5 / zoom, 0, TAU);
          ctx.stroke();
        }

        // Hover / selected halo.
        if (id === this.selectedId || id === this.hoveredId) {
          ctx.globalAlpha = 1;
          ctx.strokeStyle = withAlpha(theme.accent, id === this.selectedId ? 0.95 : 0.7);
          ctx.lineWidth = (id === this.selectedId ? 2.4 : 1.8) / zoom;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, r + 5 / zoom, 0, TAU);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
    }

    /**
     * Largest project-hub weight in the current layout (LOD normalizer). A legacy
     * v1 `dashboard` node is deliberately excluded: its weight aggregates the whole
     * graph and would flatten the project prominence curve.
     */
    maxProjectWeight() {
      const layout = this.current;
      if (!layout || !layout.nodes) return 1;
      let max = 1;
      for (const id of Object.keys(layout.nodes)) {
        const node = layout.nodes[id];
        if (!node || node.kind !== 'project_hub') continue;
        const weight = Number.isFinite(node.weight) ? node.weight : 1;
        if (weight > max) max = weight;
      }
      return max;
    }

    labelRelativeZoom(zoom) {
      return zoom / Math.max(0.005, this.baseFitZoom || 1);
    }

    labelFocus(id, relZoom, focus) {
      if (id === this.hoveredId) return LABEL_FOCUS.hovered;
      if (id === this.selectedId) return LABEL_FOCUS.selected;
      if (!focus || !focus.has(id)) return 0;
      if (this.focusAncestors.has(id)) return LABEL_FOCUS.ancestor;
      if (relZoom >= 1.15 && this.focusDirectChildren.has(id)) return LABEL_FOCUS.child;
      return 0;
    }

    /** Project prominence and card depth determine the underlying zoom fade. */
    labelAlpha(node, zoom, maxProjectWeight, focus = this.focusSet) {
      if (!node) return 0;
      const id = node.id;
      const relZoom = this.labelRelativeZoom(zoom);
      const emphasis = this.labelFocus(id, relZoom, focus);
      if (emphasis >= LABEL_FOCUS.selected) return 1;
      const tier = labelTier(node);
      let lodAlpha;
      if (tier === 0) {
        const maxWeight = Math.max(1, maxProjectWeight || this.maxProjectWeight());
        const prom = Math.log2(1 + Math.max(1, node.weight || 1)) / Math.max(1, Math.log2(1 + maxWeight));
        const startRel = 0.35 + (1 - prom) * 0.92;
        lodAlpha = smoothstep(startRel, startRel + 0.35, relZoom);
      } else {
        const [start, end] = LABEL_TIERS[tier].fade;
        lodAlpha = smoothstep(start, end, relZoom);
      }
      if (emphasis === LABEL_FOCUS.ancestor) return Math.max(lodAlpha, 0.92);
      if (emphasis === LABEL_FOCUS.child) return Math.max(lodAlpha, 0.85);
      return focus && !focus.has(id) ? lodAlpha * 0.16 : lodAlpha;
    }

    /** Crisp screen-space font for a label candidate. */
    labelFont(node) {
      const { size, weight, brightness } = LABEL_TIERS[labelTier(node)];
      const fontSize = size ?? clamp(10.5 + Math.log2(1 + (node.weight || 1)) * 0.55, 11, 13.5);
      return { size: fontSize, weight, brightness };
    }

    labelPriority(node, zoom = this.camera.zoom, focus = this.focusSet) {
      const emphasis = this.labelFocus(node.id, this.labelRelativeZoom(zoom), focus);
      const weight = node.weight || 1;
      if (emphasis === LABEL_FOCUS.hovered) return 1e9;
      if (emphasis === LABEL_FOCUS.selected) return 9e8;
      if (emphasis === LABEL_FOCUS.ancestor) return 5e5 + weight;
      if (emphasis === LABEL_FOCUS.child) return 2e5 + weight;
      return LABEL_TIERS[labelTier(node)].priority + weight;
    }

    drawLabels(ctx, map, styles, theme, focus, zoom) {
      const width = this.width || 0;
      const height = this.height || 0;
      const maxWeight = this.maxProjectWeight();
      const relZoom = this.labelRelativeZoom(zoom);
      const fontFamily = theme.font || '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif';
      const candidates = [];
      const circles = [];
      for (const id of Object.keys(map)) {
        const pos = map[id];
        const node = styles[id];
        if (!pos || !node) continue;
        const nodeAlpha = pos.alpha === undefined ? 1 : pos.alpha;
        if (nodeAlpha <= 0.02) continue;
        const active = id === this.hoveredId || id === this.selectedId;
        const rPx = Math.max(2.5, pos.r || node.r || 5) * zoom;
        const sx = (pos.x - this.camera.x) * zoom + width / 2;
        const sy = (pos.y - this.camera.y) * zoom + height / 2;
        if (rPx >= 5.5 || active) circles.push({ id, sx, sy, rPx, active });
        if (nodeAlpha <= 0.05) continue;
        const alpha = this.labelAlpha(node, zoom, maxWeight, focus) * nodeAlpha;
        if (alpha <= 0.04) continue;

        const fullLabel = this.labelText(node);
        const text = node.kind === 'card' && !active ? compactCardLabel(node, fullLabel) : fullLabel;
        if (!text) continue;

        const font = this.labelFont(node);
        if (sx < -80 || sx > width + 80 || sy < -40 || sy > height + 40) continue;

        const emphasis = this.labelFocus(id, relZoom, focus);
        candidates.push({
          id, node, text, active, sx, sy, rPx,
          alpha: alpha * font.brightness,
          color: font.weight === '400' ? theme.muted : theme.text,
          fontPx: font.size,
          weight: font.weight,
          order: emphasis ? -emphasis : labelTier(node),
          priority: this.labelPriority(node, zoom, focus)
        });
      }
      // Keep tiers strict even when a deep branch has hundreds of descendants.
      candidates.sort((a, b) => a.order - b.order || b.priority - a.priority);

      const accepted = [];
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.shadowColor = withAlpha(theme.bg, theme.dark ? 0.94 : 0.88);
      ctx.shadowBlur = 5;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 1;
      for (const candidate of candidates) {
        const { id, node, text, active, fontPx, weight, sx, sy: nodeSy, rPx, alpha } = candidate;
        const labelFont = weight + ' ' + fontPx.toFixed(2) + 'px ' + fontFamily;
        const codeFontPx = fontPx * 0.94;
        const codeFont = weight + ' ' + codeFontPx.toFixed(2) + 'px ' + fontFamily;
        const prefix = node.code + ' ';
        const split = node.kind === 'card' && node.code && text.startsWith(prefix) && text.length > prefix.length;
        const title = split ? text.slice(prefix.length) : text;

        ctx.font = labelFont;
        let textWidth = ctx.measureText(title).width;
        let titleOffset = 0;
        if (split) {
          const spaceWidth = ctx.measureText(' ').width;
          ctx.font = codeFont;
          titleOffset = ctx.measureText(node.code).width + spaceWidth;
          textWidth += titleOffset;
        }
        const left = sx - textWidth / 2;
        const padX = active ? 5 : 0;
        const padY = active ? 2 : 0;
        const offset = Math.max(3, rPx) + 4;
        let sy = nodeSy + offset;
        const rectAt = (y) => ({
          left: left - padX, top: y - padY,
          right: left + textWidth + padX, bottom: y + fontPx + padY
        });
        const tier = labelTier(node);
        const hitsCircle = (rect) => circles.some((circle) =>
          circle.id !== id && (circle.active || circle.rPx >= rPx * 0.85) && circleOverlapsRect(circle, rect));
        let rect = rectAt(sy);
        if (hitsCircle(rect)) {
          const aboveY = nodeSy - offset - fontPx;
          const aboveRect = rectAt(aboveY);
          if (!hitsCircle(aboveRect)) {
            sy = aboveY;
            rect = aboveRect;
          } else if (!active && tier > 1) {
            continue;
          }
        }
        if (graphLabelOverlaps(rect, accepted)) continue;
        accepted.push(rect);

        if (active) {
          ctx.save();
          ctx.globalAlpha = 1;
          ctx.shadowColor = 'transparent';
          ctx.fillStyle = withAlpha(theme.bg, theme.dark ? 0.82 : 0.88);
          ctx.beginPath();
          ctx.roundRect(rect.left, rect.top, textWidth + padX * 2, fontPx + padY * 2, 4);
          ctx.fill();
          ctx.restore();
        }
        if (split) {
          ctx.font = codeFont;
          ctx.globalAlpha = alpha * 0.68;
          ctx.fillStyle = theme.muted;
          ctx.fillText(node.code, left, sy);
        }
        ctx.font = labelFont;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = candidate.color;
        ctx.fillText(title, left + titleOffset, sy);
      }
      ctx.globalAlpha = 1;
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
    }

    labelText(node) {
      if (node.label) return node.label;
      const title = node.title || '';
      if (node.code && title) return node.code + ' ' + title;
      return node.code || title || '';
    }

    /* ---------------- cleanup ---------------- */

    async onClose() {
      this.cancelTransition();
      this.cancelCamera();
      this.cancelPhysics();
      this.drag = null;
      this.pointerId = null;
      this.cancelPulse();
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = 0;
      }
      if (this.resizeObserver) {
        try {
          this.resizeObserver.disconnect();
        } catch (err) {
          /* ignore */
        }
        this.resizeObserver = null;
      }
      this.detachCanvasEvents();
      if (this.filterDocument) {
        this.filterDocument.removeEventListener('pointerdown', this.onFilterPointerDown, true);
        this.filterDocument.removeEventListener('keydown', this.onFilterKeyDown, true);
        this.filterDocument.removeEventListener('visibilitychange', this.onAmbientMotionChange);
      }
      this.motionPreference?.removeEventListener?.('change', this.onAmbientMotionChange);
      this.motionPreference = null;
      this.onAmbientMotionChange = null;
      this.filterDocument = null;
      this.onFilterPointerDown = null;
      this.onFilterKeyDown = null;
      this.setFilterOpen(false);
      if (this.containerEl) this.containerEl.classList.remove('ad-graph-host');
      if (this.contentEl) {
        this.contentEl.classList.remove('ad-graph');
        if (typeof this.contentEl.replaceChildren === 'function') this.contentEl.replaceChildren();
      }
      this.canvas = null;
      this.stageEl = null;
      this.triggerEl = null;
      this.triggerLabelEl = null;
      this.popoverEl = null;
      this.countEl = null;
      this.customDatesEl = null;
      this.fromInput = null;
      this.toInput = null;
      this.timeFieldButtons = [];
      this.projectListEl = null;
      this.resetRowEl = null;
      this.projectButtons.clear();
      this.fitBtn = null;
      this.emptyEl = null;
      this.presetButtons = [];
      this.posMap = {};
      this.styleNodes = {};
      this.focusSet = null;
      this.focusAncestors.clear();
      this.focusDirectChildren.clear();
      this.current = null;
      this.transition = null;
      this.themeCache = null;
    }
  }

  return AgentDeckGraphView;
}

module.exports = {
  AGENTDECK_GRAPH_TYPE, GRAPH_UI, createGraphViewClass,
  collectGraphItems, readGraphDatabaseLinks, normalizePathKey, readGraphTheme, makeEl, clamp,
  withAlpha, paintGraphGlow, traceGraphArc, strokeGraphRing, circleOverlapsRect, graphLabelOverlaps
};
