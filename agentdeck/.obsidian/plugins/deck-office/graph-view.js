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
const { createHoverController } = require('./graph-hover.js');
const starTree = require('./graph-startree.js');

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
const CLOSED_ALPHA = starTree.STARTREE_CONFIG.closedBrightness;
const LABEL_TIERS = [
  { priority: 1000, weight: String(starTree.STARTREE_CONFIG.titleWeight), brightness: starTree.STARTREE_CONFIG.labelBrightness },
  { priority: 600, size: 11.2, weight: '500', brightness: 0.90, fade: [1.24, 1.55] },
  { priority: 200, size: 10.4, weight: '400', brightness: 0.84, fade: [1.80, 2.20] },
  { priority: 0, size: 10.0, weight: '400', brightness: 0.78, fade: [2.35, 2.75] }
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

// Preserve the project hue. Thin strokes need more contrast than solid nodes.
function projectRingColor(color, dark, emphasis = 0) {
  const rgb = parseColor(color);
  if (!rgb) return dark ? '#c0c9d0' : '#475460';
  const y = .2126 * rgb.r + .7152 * rgb.g + .0722 * rgb.b;
  const target = dark ? 161 + emphasis : 105 - emphasis;
  const end = dark ? 255 : 0;
  const amount = y === end ? 0 : clamp((target - y) / (end - y), 0, 1);
  const channel = value => Math.round(value + (end - value) * amount);
  return 'rgb(' + [rgb.r, rgb.g, rgb.b].map(channel).join(', ') + ')';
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
    accent: '#a9b6c0',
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
  const dark = isDarkGraphTheme(contentEl?.ownerDocument);
  const stTheme = dark ? starTree.STARTREE_THEMES.dark : starTree.STARTREE_THEMES.light;
  const theme = {
    bg: stTheme.bg,
    bgEdge: stTheme.bgEdge,
    panel: read('--background-secondary', 'panel'),
    border: stTheme.border,
    text: stTheme.text,
    muted: stTheme.muted,
    accent: stTheme.accent,
    font: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif',
    dark
  };
  try {
    if (style && style.fontFamily) theme.font = style.fontFamily;
  } catch (err) {
    /* keep fallback */
  }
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

function buildStarTreeColors(styles, theme, dark) {
  const colors = Object.create(null);
  if (!styles) return colors;
  for (const id of Object.keys(styles)) {
    const node = styles[id];
    if (!node) continue;
    colors[id] = starTree.resolveStarTreeColor(node.color || theme.accent, dark);
  }
  return colors;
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
      this.hoverStage = 0;
      this.selectedId = null;
      this.pointerScreen = null;
      this.drag = null;
      this.galaxyDragOffset = null;
      this.pointerId = null;

      this.current = null;
      this.transition = null;
      this.rafId = 0;
      this.camRafId = 0;
      this.starAnimRafId = 0;
      this.minZoom = ZOOM_MIN;

      // StarTree sprites, hysteresis LOD, stats & smooth H2/H4 hover animations
      this.starTreeSprites = new starTree.SpriteCache(192);
      this.projectStats = new Map();
      this.calloutAnchorCache = new Map();
      this.tierVisible = { 1: false, 2: false, 3: false };
      this.focusAnim = {
        active: false, startMs: 0, fromDim: 0, toDim: 0,
        fromWeights: new Map(), toWeights: new Map(), curDim: 0, curWeights: new Map()
      };
      this.calloutAnim = {
        active: false, nodeId: null, startMs: 0,
        fromLine: 0, toLine: 0, curLine: 0, fromText: 0, toText: 0, curText: 0
      };
      this.hoverMicroAnim = { active: false, nodeId: null, startMs: 0, from: 0, to: 0, cur: 0 };
      this._syncedFocusAnchor = null;
      this._syncedCalloutAnchor = null;
      this.hoverCtrl = createHoverController({
        onChange: (st) => this.onHoverStateChange(st)
      });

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
      this.detailEl = null;
      this.detailAccentEl = null;
      this.detailTitleEl = null;
      this.detailPathEl = null;
      this.detailCodeEl = null;
      this.detailStatusEl = null;
      this.windowBlur = null;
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
      return Object.keys(this.projectPositions || {}).length > 0;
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

      const detail = makeEl(doc, 'div', 'ad-graph-detail');
      detail.hidden = true;
      detail.setAttribute('aria-live', 'polite');
      const detailAccent = makeEl(doc, 'span', 'ad-graph-detail-accent');
      const detailBody = makeEl(doc, 'div', 'ad-graph-detail-body');
      const detailTitle = makeEl(doc, 'div', 'ad-graph-detail-title');
      const detailMeta = makeEl(doc, 'div', 'ad-graph-detail-meta');
      const detailPath = makeEl(doc, 'span', 'ad-graph-detail-path');
      const detailCode = makeEl(doc, 'span', 'ad-graph-detail-code');
      const detailStatus = makeEl(doc, 'span', 'ad-graph-detail-status');
      detailMeta.appendChild(detailPath);
      detailMeta.appendChild(detailCode);
      detailMeta.appendChild(detailStatus);
      detailBody.appendChild(detailTitle);
      detailBody.appendChild(detailMeta);
      detail.appendChild(detailAccent);
      detail.appendChild(detailBody);
      stage.appendChild(detail);
      this.detailEl = detail;
      this.detailAccentEl = detailAccent;
      this.detailTitleEl = detailTitle;
      this.detailPathEl = detailPath;
      this.detailCodeEl = detailCode;
      this.detailStatusEl = detailStatus;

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
      this.windowBlur = () => this.hoverCtrl?.resetImmediate();
      if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('resize', this.windowResize);
        window.addEventListener('blur', this.windowBlur);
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
      if (typeof window !== 'undefined' && window.removeEventListener) {
        if (this.windowResize) window.removeEventListener('resize', this.windowResize);
        if (this.windowBlur) window.removeEventListener('blur', this.windowBlur);
      }
      this.windowResize = null;
      this.windowBlur = null;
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
      this.hoverCtrl?.resetImmediate();
      this.hoveredId = null;
      this.hoverStage = 0;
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
          ...engine.historyOptions(this.plugin?.settings, 'graph'),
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
      // Show explicit associations on focus without changing primary layout or local neighborhoods.
      if (filtered?.visibleNodeIds && topology.lateralEdges) {
        const ids = filtered.visibleNodeIds;
        const related = topology.lateralEdges.filter(e => e.relation === 'related' && ids.has(e.source) && ids.has(e.target));
        if (related.length) filtered = { ...filtered, visibleLateralEdges: [...filtered.visibleLateralEdges, ...related] };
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
      this.projectStats = starTree.computeProjectStats(next);
      this.calloutAnchorCache.clear();
      this.hoverCtrl?.syncVisibleNodes(next.nodes);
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
        this.calloutAnchorCache.clear();
        this.hoverCtrl?.resetImmediate();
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
      // A saved world origin can sit far off center. Only move the camera.
      const custom = bounds === this.current?.bounds && this.hasCustomProjectPositions();
      const cx = custom ? (bounds.minX + bounds.maxX) / 2 : (bounds.cx || 0);
      const cy = custom ? (bounds.minY + bounds.maxY) / 2 : (bounds.cy || 0);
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

    // Compatibility query for lifecycle consumers. Does not schedule work.
    hasPulsingNodes() {
      const map = this.posMap || {};
      const styles = this.styleNodes || {};
      for (const id of Object.keys(map)) {
        const node = styles[id];
        if (!node) continue;
        if (!node.activity || node.activity === 'open' || node.bridge || node.historical) continue;
        const alpha = map[id] && map[id].alpha === undefined ? 1 : (map[id] ? map[id].alpha : 0);
        if (alpha > 0.05) return true;
      }
      return false;
    }

    // Status glyphs are static. Only animate the Inbox belt briefly after input.
    wakeBelt() {
      this.beltUntil = Date.now() + 1250;
      this.startPulseLoop();
    }

    startPulseLoop() {
      if (this.pulseActive || !this.canvas) return;
      if (this.documentHidden() || this.reducedMotion()) {
        this.beltSpeedFactor = 0;
        return;
      }
      if (!this.inboxBelt() || (this.beltUntil && Date.now() >= this.beltUntil)) return;
      this.beltUntil ??= Date.now() + 1250;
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
        if (!belt || Date.now() >= this.beltUntil || this.canvas.isConnected === false ||
            this.canvas.closest?.('.workspace-leaf')?.offsetParent === null) {
          this.cancelPulse();
          return;
        }
        const previousAngle = this.beltAngle;
        this.tickBelt(nowMs, belt);
        if (this.beltAngle !== previousAngle &&
            (this.lastAmbientFrame == null || nowMs - this.lastAmbientFrame >= 32 || !this.beltSpeedFactor)) {
          this.lastAmbientFrame = nowMs;
          this.draw();
        }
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
      this.wakeBelt();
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
      this.calloutAnchorCache?.clear();
      this.hoverCtrl?.resetImmediate();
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
      this.wakeBelt();
      if (!this.canvas) return;
      const point = this.localPoint(event);
      this.pointerScreen = point;
      if (this.drag && this.drag.id === event.pointerId) {
        const dx = point.x - this.drag.lastX;
        const dy = point.y - this.drag.lastY;
        this.drag.lastX = point.x;
        this.drag.lastY = point.y;
        this.drag.moved += Math.abs(dx) + Math.abs(dy);

        if (this.drag.galaxyId) {
          if (Math.hypot(point.x - this.drag.startX, point.y - this.drag.startY) > 4 || this.drag.mode === 'galaxy') {
            this.hoverCtrl?.resetImmediate();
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
            this.hoverCtrl?.resetImmediate();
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
          this.hoverCtrl?.resetImmediate();
          this.cancelCamera();
          this.camera.x -= dx / this.camera.zoom;
          this.camera.y -= dy / this.camera.zoom;
          this.draw();
        }
        return;
      }
      const id = this.hitTest(point.x, point.y);
      const nextHover = id || null;
      this.canvas.style.cursor = nextHover ? 'pointer' : 'grab';
      if (this.hoverCtrl) {
        this.hoverCtrl.setProgressive(!this.reducedMotion());
        this.hoverCtrl.pointerMove(nextHover);
      } else {
        const changed = nextHover !== this.hoveredId;
        this.hoveredId = nextHover;
        this.hoverStage = nextHover ? 4 : 0;
        if (changed) this.draw();
      }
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
      if (event.type === 'pointercancel') {
        this.hoverCtrl?.resetImmediate();
        return;
      }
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
      if (drag.moved > 4 ||
          Math.hypot(point.x - drag.startX, point.y - drag.startY) > 4) return;
      const id = this.hitTest(point.x, point.y);
      if (!id) {
        this.selectedId = null;
        this.hoverCtrl?.resetImmediate();
        this.updateDetailCard();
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
      if (this.canvas) this.canvas.style.cursor = 'grab';
      if (this.hoverCtrl) {
        this.hoverCtrl.pointerLeave();
        return;
      }
      if (this.hoveredId === null) return;
      this.hoveredId = null;
      this.hoverStage = 0;
      this.draw();
    }

    nodeById(id) {
      const layout = this.current;
      if (!layout || !layout.nodes) return null;
      return layout.nodes[id] || null;
    }

    hitTest(screenX, screenY) {
      const map = this.posMap || {};
      const styles = this.styleNodes || {};
      const zoom = this.camera.zoom || 1;
      const wx = this.worldX(screenX);
      const wy = this.worldY(screenY);
      const tolerance = 4 / zoom;
      let best = null;
      let bestDistance = Infinity;
      for (const id of Object.keys(map)) {
        const pos = map[id];
        if (!pos) continue;
        if ((pos.alpha === undefined ? 1 : pos.alpha) <= 0.05) continue;
        const styleNode = styles[id];
        const vr = styleNode
          ? starTree.nodeVisualRadius(styleNode, zoom, undefined, pos.r)
          : Math.max(2.5, pos.r || 0);
        const radius = vr + tolerance;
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

    /* ---------------- theme & StarTree animations ---------------- */

    theme() {
      const next = readGraphTheme(this.contentEl);
      if (this.themeCache && this.themeCache.dark !== next.dark) {
        this.starTreeSprites?.clear();
      }
      return (this.themeCache = next);
    }

    effectiveHoverAnchors() {
      const liveCtrl = Boolean(this.hoverCtrl && this.hoverCtrl.hoveredId && this.hoverCtrl.hoveredId === this.hoveredId);
      const hoverFocus = liveCtrl ? ((this.hoverStage || 0) >= 2 ? this.hoveredId : null) : (this.hoveredId || null);
      const hoverCallout = liveCtrl ? ((this.hoverStage || 0) >= 3 ? this.hoveredId : null) : (this.hoveredId || null);
      return {
        hoverFocusId: hoverFocus,
        focusAnchorId: hoverFocus || this.selectedId || null,
        calloutAnchorId: hoverCallout || this.selectedId || null
      };
    }

    recomputeStarFocusTargets(instant = false, anchorId = null) {
      const layout = this.current;
      const fa = this.focusAnim ||= {
        active: false, startMs: 0, fromDim: 0, toDim: 0,
        fromWeights: new Map(), toWeights: new Map(), curDim: 0, curWeights: new Map()
      };
      const toWeights = new Map();
      let toDim = 0;

      if (layout && anchorId && layout.nodes && layout.nodes[anchorId]) {
        toDim = 1;
        const node = layout.nodes[anchorId];
        if (node.kind === 'project_hub' || node.kind === 'dashboard') {
          for (const id of Object.keys(layout.nodes)) {
            const n = layout.nodes[id];
            if (id === anchorId) toWeights.set(id, 1.0);
            else if (n.project === node.project) toWeights.set(id, starTree.isSubHub(n) ? 0.94 : 0.80);
          }
        } else {
          const { parentOf, childrenOf } = indexPrimaryEdges(layout.primaryEdges || []);
          toWeights.set(anchorId, 1.0);
          let cursor = anchorId;
          let step = 1;
          const guard = new Set([anchorId]);
          while (parentOf.has(cursor)) {
            const pid = parentOf.get(cursor);
            if (guard.has(pid)) break;
            guard.add(pid);
            toWeights.set(pid, Math.max(toWeights.get(pid) || 0, clamp(0.96 - step * 0.04, 0.78, 0.96)));
            const kind = layout.nodes[pid]?.kind;
            if (kind === 'project_hub' || kind === 'dashboard') break;
            cursor = pid;
            step += 1;
          }
          for (const cid of childrenOf.get(anchorId) || []) {
            if (layout.nodes[cid]) toWeights.set(cid, 0.86);
          }
          for (const le of layout.lateralEdges || []) {
            if (le.source === anchorId && layout.nodes[le.target]) {
              toWeights.set(le.target, Math.max(toWeights.get(le.target) || 0, 0.78));
            } else if (le.target === anchorId && layout.nodes[le.source]) {
              toWeights.set(le.source, Math.max(toWeights.get(le.source) || 0, 0.78));
            }
          }
        }
      }

      this._syncedFocusAnchor = anchorId || null;
      if (instant) {
        this.focusAnim = {
          active: false, startMs: 0, fromDim: toDim, toDim,
          fromWeights: new Map(toWeights), toWeights, curDim: toDim, curWeights: new Map(toWeights)
        };
      } else {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this.focusAnim = {
          active: true, startMs: now,
          fromDim: fa.curDim, toDim,
          fromWeights: new Map(fa.curWeights), toWeights,
          curDim: fa.curDim, curWeights: new Map(fa.curWeights)
        };
      }
    }

    onHoverStateChange(st) {
      const prevHover = this.hoveredId;
      const prevStage = this.hoverStage || 0;
      this.hoveredId = st.hoveredId;
      this.hoverStage = st.stage || 0;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const instant = this.reducedMotion() || !this.canvas;

      const micro = this.hoverMicroAnim ||= { active: false, nodeId: null, startMs: 0, from: 0, to: 0, cur: 0 };
      const microTarget = this.hoveredId || this.selectedId;
      if (prevHover !== this.hoveredId || prevStage !== this.hoverStage) {
        if (instant) {
          this.hoverMicroAnim = {
            active: false, nodeId: microTarget, startMs: 0,
            from: microTarget ? 1 : 0, to: microTarget ? 1 : 0, cur: microTarget ? 1 : 0
          };
        } else {
          this.hoverMicroAnim = {
            active: true,
            nodeId: microTarget || micro.nodeId,
            startMs: now,
            from: microTarget ? (prevHover !== this.hoveredId ? 0.15 : micro.cur) : micro.cur,
            to: microTarget ? 1 : 0,
            cur: micro.cur
          };
        }
      }

      const { focusAnchorId, calloutAnchorId } = this.effectiveHoverAnchors();
      if (focusAnchorId !== this._syncedFocusAnchor) {
        this.recomputeStarFocusTargets(instant, focusAnchorId);
      }

      const ca = this.calloutAnim ||= {
        active: false, nodeId: null, startMs: 0,
        fromLine: 0, toLine: 0, curLine: 0, fromText: 0, toText: 0, curText: 0
      };
      if (calloutAnchorId !== ca.nodeId || (calloutAnchorId && ca.toLine === 0)) {
        if (instant) {
          this.calloutAnim = {
            active: false, nodeId: calloutAnchorId, startMs: 0,
            fromLine: calloutAnchorId ? 1 : 0, toLine: calloutAnchorId ? 1 : 0, curLine: calloutAnchorId ? 1 : 0,
            fromText: calloutAnchorId ? 1 : 0, toText: calloutAnchorId ? 1 : 0, curText: calloutAnchorId ? 1 : 0
          };
        } else {
          this.calloutAnim = {
            active: Boolean(calloutAnchorId || ca.curLine > 0.02),
            nodeId: calloutAnchorId || ca.nodeId,
            startMs: now,
            fromLine: calloutAnchorId ? 0 : ca.curLine,
            toLine: calloutAnchorId ? 1 : 0,
            curLine: calloutAnchorId ? 0 : ca.curLine,
            fromText: calloutAnchorId ? 0 : ca.curText,
            toText: calloutAnchorId ? 1 : 0,
            curText: calloutAnchorId ? 0 : ca.curText
          };
        }
        this._syncedCalloutAnchor = calloutAnchorId;
      }

      this.updateDetailCard();
      if (this.canvas) {
        this.draw();
        if (!instant && (this.hoverMicroAnim.active || this.focusAnim.active || this.calloutAnim.active)) {
          this.startStarAnimLoop();
        }
      }
    }

    startStarAnimLoop() {
      if (this.starAnimRafId || !this.canvas) return;
      const raf = this.raf();
      const step = (nowMs) => {
        this.starAnimRafId = 0;
        const now = Number.isFinite(nowMs) ? nowMs : (typeof performance !== 'undefined' ? performance.now() : Date.now());
        let active = false;

        if (this.hoverMicroAnim?.active) {
          const t = clamp((now - this.hoverMicroAnim.startMs) / starTree.STARTREE_CONFIG.hoverMicroMs, 0, 1);
          this.hoverMicroAnim.cur = lerp(this.hoverMicroAnim.from, this.hoverMicroAnim.to, easeOut(t));
          if (t >= 1) {
            this.hoverMicroAnim.active = false;
            if (this.hoverMicroAnim.to === 0) this.hoverMicroAnim.nodeId = null;
          } else {
            active = true;
          }
        }

        if (this.focusAnim?.active) {
          const t = clamp((now - this.focusAnim.startMs) / starTree.STARTREE_CONFIG.focusAnimMs, 0, 1);
          const k = easeOut(t);
          this.focusAnim.curDim = lerp(this.focusAnim.fromDim, this.focusAnim.toDim, k);
          const cur = new Map();
          const keys = new Set([...this.focusAnim.fromWeights.keys(), ...this.focusAnim.toWeights.keys()]);
          for (const id of keys) {
            const v = lerp(this.focusAnim.fromWeights.get(id) || 0, this.focusAnim.toWeights.get(id) || 0, k);
            if (v > 0.01) cur.set(id, v);
          }
          this.focusAnim.curWeights = cur;
          if (t >= 1) this.focusAnim.active = false;
          else active = true;
        }

        if (this.calloutAnim?.active) {
          const t = clamp((now - this.calloutAnim.startMs) / starTree.STARTREE_CONFIG.calloutAnimMs, 0, 1);
          const kLine = easeOut(clamp(t * 1.25, 0, 1));
          const kText = easeOut(clamp((t - 0.15) / 0.85, 0, 1));
          this.calloutAnim.curLine = lerp(this.calloutAnim.fromLine, this.calloutAnim.toLine, kLine);
          this.calloutAnim.curText = lerp(this.calloutAnim.fromText, this.calloutAnim.toText, kText);
          if (t >= 1) {
            this.calloutAnim.active = false;
            if (this.calloutAnim.toLine === 0) this.calloutAnim.nodeId = null;
          } else {
            active = true;
          }
        }

        this.draw();
        if (active && this.canvas) {
          this.starAnimRafId = raf(step);
        }
      };
      this.starAnimRafId = raf(step);
    }

    cancelStarAnim() {
      if (this.starAnimRafId) {
        const cancel = this.caf();
        cancel(this.starAnimRafId);
        this.starAnimRafId = 0;
      }
    }

    formatDetailStatus(node) {
      const en = this.lang === 'en';
      if (node.kind === 'project_hub' || node.kind === 'dashboard') {
        const stats = this.projectStats?.get(node.project);
        if (!stats) return en ? 'Project Hub' : '项目中心';
        return starTree.projectSummary(stats, en);
      }
      if (starTree.failedTask(node)) return en ? 'Failed / Issue' : '异常';
      if (starTree.pendingReview(node)) return en ? 'Awaiting Review' : '已完成待验收';
      if (node.activity === 'async') return en ? 'External Running' : '外部运行';
      if (node.activity === 'in_progress') return en ? 'In Progress' : '进行中';
      if (node.activity === 'attention') {
        if (node.status === 'blocked') return en ? 'Blocked' : '阻塞';
        return en ? 'Needs Attention' : '待处理';
      }
      if (node.activity === 'open') return en ? 'Not Started' : '待开始';
      if (node.status === 'completed') {
        return node.reviewStatus === 'passed' ? (en ? 'Closed' : '已结案') : (en ? 'Awaiting Review' : '已完成待验收');
      }
      if (node.status === 'closed') return en ? 'Closed' : '已结案';
      if (node.status === 'cancelled') return en ? 'Cancelled' : '已取消';
      if (node.status === 'deferred') return en ? 'Deferred' : '暂缓';
      if (starTree.isFailureStatus(node.status, node.activity)) return en ? 'Failed / Issue' : '异常';
      return starTree.cleanTextValue(node.status) || (en ? 'Task' : '任务');
    }

    updateDetailCard() {
      const el = this.detailEl;
      if (!el) return;
      const liveCtrl = Boolean(this.hoverCtrl && this.hoverCtrl.hoveredId && this.hoverCtrl.hoveredId === this.hoveredId);
      const showId = !this.drag && (this.selectedId || (liveCtrl ? ((this.hoverStage || 0) >= 4 ? this.hoveredId : null) : this.hoveredId));
      const layout = this.current;
      const node = showId && layout?.nodes ? layout.nodes[showId] : null;
      if (!node) {
        el.hidden = true;
        return;
      }
      const theme = this.theme();
      const dark = theme.dark !== false;
      const color = starTree.resolveStarTreeColor(node.color || theme.accent, dark);
      const titleText = starTree.cleanTextValue(node.title) || starTree.cleanTextValue(node.label) || starTree.cleanTextValue(node.project) || starTree.cleanTextValue(node.code);
      if (!titleText) {
        el.hidden = true;
        return;
      }

      const chain = [];
      let cur = node;
      const guard = new Set([node.id]);
      while (cur && cur.parentId && layout.nodes[cur.parentId] && !guard.has(cur.parentId)) {
        cur = layout.nodes[cur.parentId];
        guard.add(cur.id);
        chain.unshift(cur.kind === 'project_hub' ? (cur.project || cur.title) : (cur.code || cur.title));
      }

      if (this.detailAccentEl) this.detailAccentEl.style.background = color;
      if (this.detailTitleEl) this.detailTitleEl.textContent = titleText;
      if (this.detailPathEl) {
        const fallback = node.project || (this.lang === 'en' ? 'Independent Task' : '外围独立任务');
        this.detailPathEl.textContent = chain.length ? chain.join(' › ') : fallback;
      }
      if (this.detailCodeEl) {
        const showCode = node.kind !== 'project_hub' ? starTree.cleanTextValue(node.code) : '';
        this.detailCodeEl.textContent = showCode;
        this.detailCodeEl.hidden = !showCode;
      }
      if (this.detailStatusEl) {
        this.detailStatusEl.textContent = this.formatDetailStatus(node);
      }
      el.hidden = false;
    }

    getUiExcludeZones() {
      const zones = [
        { left: this.width - 310, top: 0, right: this.width, bottom: 56 }
      ];
      const stageRect = this.canvas?.getBoundingClientRect?.();
      const addRect = (el, pad = 6) => {
        if (!el || el.hidden || !stageRect || typeof el.getBoundingClientRect !== 'function') return;
        const r = el.getBoundingClientRect();
        if (!r || (!r.width && !r.height)) return;
        zones.push({
          left: r.left - stageRect.left - pad,
          top: r.top - stageRect.top - pad,
          right: r.right - stageRect.left + pad,
          bottom: r.bottom - stageRect.top + pad
        });
      };
      addRect(this.popoverEl, 8);
      addRect(this.detailEl, 6);
      return zones;
    }

    /* ---------------- focus set ---------------- */

    focusSetFor() {
      this.focusAncestors.clear();
      this.focusDirectChildren.clear();
      const { hoverFocusId } = this.effectiveHoverAnchors ? this.effectiveHoverAnchors() : { hoverFocusId: this.hoveredId };
      const roots = [];
      if (hoverFocusId) roots.push(hoverFocusId);
      if (this.selectedId && this.selectedId !== hoverFocusId) roots.push(this.selectedId);
      if (!roots.length) return null;
      const layout = this.current;
      if (!layout) return null;

      let edgeIdx = this._edgeIndexCache;
      if (!edgeIdx || edgeIdx.layout !== layout) {
        edgeIdx = { layout, ...indexPrimaryEdges(layout.primaryEdges) };
        this._edgeIndexCache = edgeIdx;
      }
      const { parentOf, childrenOf } = edgeIdx;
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
      const stationary = !this.transition && !this.liveNodes && !this.galaxyDragOffset;
      if (stationary && this.staticPositions?.layout === layout &&
          this.staticPositions.angle === this.beltAngle) return this.staticPositions;
      const prevNodes = this.transition && this.transition.prev && this.transition.prev.nodes
        ? this.transition.prev.nodes
        : {};
      const styles = this.transition ? Object.assign({}, prevNodes, layout.nodes) : layout.nodes;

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
      if (stationary) this.staticPositions = { layout, angle: this.beltAngle, map, styles };
      return { map, styles };
    }

    buildColorMap(styles, theme, dark) {
      return buildStarTreeColors(styles, theme, dark);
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
      const dark = theme.dark !== false;
      const zoom = this.camera.zoom;
      const dpr = this.dpr || 1;

      if (layout && (!this.projectStats || !this.projectStats.size)) {
        this.projectStats = starTree.computeProjectStats(layout);
      }

      // Sync focus/callout state when set directly (e.g. unit tests or programmatic focus)
      const { focusAnchorId, calloutAnchorId } = this.effectiveHoverAnchors();
      if (focusAnchorId !== this._syncedFocusAnchor && !this.focusAnim?.active) {
        this.recomputeStarFocusTargets(true, focusAnchorId);
      }
      if (calloutAnchorId !== this._syncedCalloutAnchor && !this.calloutAnim?.active) {
        this.calloutAnim = {
          active: false,
          nodeId: calloutAnchorId,
          startMs: 0,
          fromLine: calloutAnchorId ? 1 : 0,
          toLine: calloutAnchorId ? 1 : 0,
          curLine: calloutAnchorId ? 1 : 0,
          fromText: calloutAnchorId ? 1 : 0,
          toText: calloutAnchorId ? 1 : 0,
          curText: calloutAnchorId ? 1 : 0
        };
        this._syncedCalloutAnchor = calloutAnchorId;
      }

      this.focusSet = this.focusSetFor();
      const focus = this.focusSet;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      starTree.drawStarTreeBackground(ctx, this.width, this.height, theme);

      ctx.translate(this.width / 2, this.height / 2);
      ctx.scale(zoom, zoom);
      ctx.translate(-this.camera.x, -this.camera.y);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      if (!layout) return;

      const margin = Math.max(120, 140 / Math.max(0.05, zoom));
      const halfW = this.width / (2 * Math.max(0.05, zoom)) + margin;
      const halfH = this.height / (2 * Math.max(0.05, zoom)) + margin;
      const viewBounds = {
        minX: this.camera.x - halfW,
        maxX: this.camera.x + halfW,
        minY: this.camera.y - halfH,
        maxY: this.camera.y + halfH
      };
      const transitioning = Boolean(this.transition && this.transition.t < 1);
      const cHit = !transitioning && this._starColorCache;
      if (cHit && cHit.layout === layout && cHit.dark === dark && cHit.accent === theme.accent) {
        this._frameColors = cHit.colors;
      } else {
        const builtColors = buildStarTreeColors(styles, theme, dark);
        this._frameColors = builtColors;
        if (!transitioning) {
          this._starColorCache = { layout, dark, accent: theme.accent, colors: builtColors };
        }
      }
      this._frameViewBounds = viewBounds;

      this.drawGalaxies(ctx, theme);
      this.drawSubGalaxies(ctx, map, theme, zoom);
      this.drawPrimaryEdges(ctx, map, theme, focus, zoom);
      this.drawLateralEdges(ctx, map, theme, zoom);
      const geometry = this.screenGeometry(map, styles, this.width, this.height, zoom, 72);
      this.drawNodes(ctx, map, styles, theme, focus, zoom, geometry.circleById);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      const labelCtx = this.drawLabels(ctx, map, styles, theme, focus, zoom, geometry);

      const ca = this.calloutAnim;
      const caId = ca?.nodeId || calloutAnchorId;
      const caNode = caId ? (styles[caId] || layout.nodes?.[caId]) : null;
      const caCircle = caId && labelCtx?.circleById ? labelCtx.circleById.get(caId) : null;
      if (caNode && caCircle && ((ca?.curLine ?? 1) > 0.02 || (ca?.curText ?? 1) > 0.02)) {
        starTree.drawH2Callout(ctx, {
          node: caNode,
          ci: caCircle,
          layout,
          projectStats: this.projectStats,
          colorsById: this._frameColors,
          theme,
          dark,
          lang: this.lang,
          width: this.width,
          height: this.height,
          lineP: ca ? ca.curLine : 1,
          textP: ca ? ca.curText : 1,
          circles: labelCtx.circles,
          screenEdges: labelCtx.screenEdges,
          accepted: labelCtx.accepted,
          hubRects: labelCtx.hubRects,
          uiZones: this.getUiExcludeZones(),
          pointerScreen: this.pointerScreen,
          calloutAnchorCache: this.calloutAnchorCache
        });
      }

      this._frameColors = null;
      this._frameViewBounds = null;
      this.startPulseLoop();
    }

    drawGalaxies(ctx, theme) {
      const layout = this.current;
      if (!layout) return;
      const dark = theme.dark !== false;
      const map = this.posMap || {};
      const styles = this.styleNodes || layout.nodes || {};
      const colorsById = this._frameColors || buildStarTreeColors(styles, theme, dark);
      const { focusAnchorId } = this.effectiveHoverAnchors ? this.effectiveHoverAnchors() : { focusAnchorId: this.hoveredId || this.selectedId };
      const fa = this.focusAnim || { curDim: this.focusSet ? 1 : 0, curWeights: new Map() };
      starTree.drawStarTreeTerritoryAndGlows(ctx, {
        layout,
        posMap: map,
        styles,
        colorsById,
        theme,
        dark,
        zoom: this.camera?.zoom || 1,
        renderedBelt: this.renderedInboxBelt(),
        galaxyDragOffset: this.galaxyDragOffset,
        focusDim: fa.curDim,
        focusWeights: fa.curWeights,
        focusAnchorId,
        sprites: this.starTreeSprites,
        doc: this.filterDocument || (typeof document !== 'undefined' ? document : null)
      });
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
      const dark = theme.dark !== false;
      const styles = this.styleNodes || layout.nodes || {};
      const colorsById = this._frameColors || buildStarTreeColors(styles, theme, dark);
      const fa = this.focusAnim || { curDim: focus ? 1 : 0, curWeights: new Map() };
      starTree.drawStarTreePrimaryEdges(ctx, {
        layout,
        edges: this.blendedPrimaryEdges(),
        posMap: map,
        styles,
        colorsById,
        theme,
        dark,
        zoom: zoom || 1,
        viewBounds: this._frameViewBounds || null,
        focusDim: fa.curDim,
        focusWeights: fa.curWeights
      });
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
        const related = edge.relation === 'related';
        ctx.setLineDash(related ? [1.5, 3] : edge.relation === 'derived_from' ? [8, 3, 2, 3] : [4, 4]);
        ctx.lineWidth = (related ? 1 : 1.2) / zoom;
        const { cx, cy } = traceGraphArc(ctx, a, b);
        ctx.stroke();
        ctx.setLineDash([]);

        if (related) continue;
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

    drawNodes(ctx, map, styles, theme, focus, zoom, circleById) {
      const dark = theme.dark !== false;
      const colorsById = this._frameColors || buildStarTreeColors(styles, theme, dark);
      const fa = this.focusAnim || (() => {
        const w = new Map();
        if (focus) for (const fid of focus) w.set(fid, 1);
        return { curDim: focus ? 1 : 0, curWeights: w };
      })();
      if (focus && !this.focusAnim) {
        for (const fid of focus) if (!fa.curWeights.has(fid)) fa.curWeights.set(fid, 1);
      }
      const ma = this.hoverMicroAnim || { nodeId: this.hoveredId || this.selectedId || null, cur: (this.hoveredId || this.selectedId) ? 1 : 0 };
      starTree.drawStarTreeNodes(ctx, {
        circleById,
        posMap: map || {},
        styles: styles || {},
        colorsById,

        theme,
        dark,
        zoom: zoom || 1,
        viewBounds: this._frameViewBounds || null,
        hoveredId: this.hoveredId || null,
        selectedId: this.selectedId || null,
        focusDim: fa.curDim,
        focusWeights: fa.curWeights,
        hoverMicroId: ma.nodeId,
        hoverMicroCur: ma.cur,
        sprites: this.starTreeSprites || null,
        doc: this.filterDocument || (typeof document !== 'undefined' ? document : null)
      });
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
      const { focusAnchorId } = this.effectiveHoverAnchors ? this.effectiveHoverAnchors() : { focusAnchorId: this.hoveredId };
      if (id === focusAnchorId) return LABEL_FOCUS.hovered;
      if (id === this.selectedId) return LABEL_FOCUS.selected;
      if (!focus || !focus.has(id)) return 0;
      if (this.focusAncestors.has(id)) return LABEL_FOCUS.ancestor;
      if (relZoom >= 1.15 && this.focusDirectChildren.has(id)) return LABEL_FOCUS.child;
      return 0;
    }

    /** StarTree hysteresis LOD + comfortable non-focus retention. */
    labelAlpha(node, zoom, maxProjectWeight, focus = this.focusSet) {
      if (!node) return 0;
      const id = node.id;
      const relZoom = this.labelRelativeZoom(zoom);
      const effZoom = relZoom * (starTree.STARTREE_CONFIG.labelDensity ?? 0.96);
      const emphasis = this.labelFocus(id, relZoom, focus);
      if (emphasis >= LABEL_FOCUS.selected) return 1;
      const tier = labelTier(node);
      let lodAlpha;
      if (tier === 0) {
        lodAlpha = smoothstep(0.24, 0.44, effZoom);
      } else {
        const [start, end] = LABEL_TIERS[tier].fade;
        lodAlpha = smoothstep(start, end, effZoom);
      }
      if (emphasis === LABEL_FOCUS.ancestor) return Math.max(lodAlpha, 0.92);
      if (emphasis === LABEL_FOCUS.child) return Math.max(lodAlpha, 0.85);
      if (focus && !focus.has(id)) {
        const keep = tier === 0 ? starTree.STARTREE_CONFIG.nonFocusHubTitleMin : starTree.STARTREE_CONFIG.nonFocusDim;
        return lodAlpha * keep;
      }
      return lodAlpha;
    }

    /** Crisp screen-space StarTree font sizing for a label candidate. */
    labelFont(node) {
      const tier = labelTier(node);
      const { size, weight, brightness } = LABEL_TIERS[tier];
      if (tier === 0) {
        const base = starTree.STARTREE_CONFIG.titleSize;
        const prom = Math.log2(1 + Math.max(1, node.weight || 1));
        return { size: clamp(base - 1.0 + prom * 0.30, 11.2, base + 1.2), weight, brightness };
      }
      return { size, weight, brightness };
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

    updateHysteresisTiers(effZoom) {
      const prev = this.tierVisible || { 1: false, 2: false, 3: false };
      const next = { ...prev };
      if (!next[1] && effZoom >= 1.38) next[1] = true;
      else if (next[1] && effZoom <= 1.24) next[1] = false;
      if (!next[2] && effZoom >= 1.98) next[2] = true;
      else if (next[2] && effZoom <= 1.80) next[2] = false;
      if (!next[3] && effZoom >= 2.55) next[3] = true;
      else if (next[3] && effZoom <= 2.35) next[3] = false;
      this.tierVisible = next;
      return next;
    }

    // One camera snapshot per view. Moving, dragging, filtering or resizing invalidates it.
    screenGeometry(map, styles, width, height, zoom, CELL) {
      const { x, y } = this.camera;
      const cache = this.labelGeometry;
      const reusable = map === this.staticPositions?.map;
      if (reusable && cache?.map === map && cache.x === x && cache.y === y &&
          cache.width === width && cache.height === height && cache.zoom === zoom) return cache;

      const circles = [];
      const circleById = new Map();
      const circleGrid = new Map();
      let maxRadius = 0;
      for (const id of Object.keys(map)) {
        const pos = map[id];
        const node = styles[id];
        if (!pos || !node) continue;
        const nodeAlpha = pos.alpha ?? 1;
        if (nodeAlpha <= 0.02) continue;
        const sx = (pos.x - x) * zoom + width / 2;
        const sy = (pos.y - y) * zoom + height / 2;
        if (sx < -120 || sx > width + 120 || sy < -120 || sy > height + 120) continue;
        const rWorld = starTree.nodeVisualRadius(node, zoom, undefined, pos.r);
        const core = rWorld * zoom;
        const marker = starTree.statusMarker(node, core);
        const rPx = core + (marker?.extent || 0);
        const circle = { id, node, sx, sy, rPx, core, marker, rWorld, nodeAlpha, active: false };
        circles.push(circle);
        circleById.set(id, circle);
        maxRadius = Math.max(maxRadius, rPx);
        const key = Math.floor(sx / CELL) + ':' + Math.floor(sy / CELL);
        if (!circleGrid.has(key)) circleGrid.set(key, []);
        circleGrid.get(key).push(circle);
      }
      // Share free space between neighboring rings. Never displace a task
      // or shrink its core to fit a status glyph.
      for (const c of circles) {
        const m = c.marker;
        if (!m) continue;
        let allowance = m.extent;
        const reach = c.rPx + maxRadius + 0.5;
        for (let gx = Math.floor((c.sx - reach) / CELL); gx <= Math.floor((c.sx + reach) / CELL); gx++) {
          for (let gy = Math.floor((c.sy - reach) / CELL); gy <= Math.floor((c.sy + reach) / CELL); gy++) {
            const neighbors = circleGrid.get(gx + ':' + gy);
            if (!neighbors) continue;
            for (const n of neighbors) {
              if (n === c) continue;
              const dx = n.sx - c.sx, dy = n.sy - c.sy;
              if (Math.abs(dx) > reach || Math.abs(dy) > reach) continue;
              const free = Math.sqrt(dx * dx + dy * dy) - c.core - n.core - 0.35;
              allowance = Math.min(allowance, n.marker ? free / 2 : free);
            }
          }
        }
        if (allowance < m.extent) {
          const scale = Math.max(0, allowance / m.extent);
          m.gap *= scale;
          m.width *= scale;
          m.dot *= scale;
          m.extent *= scale;
          c.rPx = c.core + m.extent;
          if (m.width < 0.25) m.hidden = true;
        }
      }
      const screenEdges = [];
      const edgeGrid = circles.length > 450 && this.tierVisible[1] ? new Map() : null;
      const padScreen = 90;
      for (const e of this.current?.primaryEdges || []) {
        const ca = circleById.get(e.source);
        const cb = circleById.get(e.target);
        if (!ca || !cb) continue;
        if (Math.max(ca.sx, cb.sx) < -padScreen || Math.min(ca.sx, cb.sx) > width + padScreen ||
            Math.max(ca.sy, cb.sy) < -padScreen || Math.min(ca.sy, cb.sy) > height + padScreen) continue;
        const edge = { x1: ca.sx, y1: ca.sy, x2: cb.sx, y2: cb.sy, s: e.source, t: e.target };
        screenEdges.push(edge);
        if (!edgeGrid) continue;
        for (let gx = Math.floor(Math.min(ca.sx, cb.sx) / CELL); gx <= Math.floor(Math.max(ca.sx, cb.sx) / CELL); gx++) {
          for (let gy = Math.floor(Math.min(ca.sy, cb.sy) / CELL); gy <= Math.floor(Math.max(ca.sy, cb.sy) / CELL); gy++) {
            const key = gx + ':' + gy;
            if (!edgeGrid.has(key)) edgeGrid.set(key, []);
            edgeGrid.get(key).push(edge);
          }
        }
      }

      const result = { map, x, y, width, height, zoom, circles, circleById, circleGrid, maxRadius, screenEdges, edgeGrid };
      this.labelGeometry = reusable ? result : null;
      return result;
    }

    drawLabels(ctx, map, styles, theme, focus, zoom, geometry) {
      const width = this.width || 0;
      const height = this.height || 0;
      const maxWeight = this.maxProjectWeight();
      const relZoom = this.labelRelativeZoom(zoom);
      const effZoom = relZoom * (starTree.STARTREE_CONFIG.labelDensity ?? 0.96);
      this.updateHysteresisTiers(effZoom);
      const sansFont = theme.font || '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif';
      const monoFont = '"JetBrains Mono", "Cascadia Mono", "Consolas", ui-monospace, monospace';

      const { focusAnchorId, calloutAnchorId } = this.effectiveHoverAnchors ? this.effectiveHoverAnchors() : {
        focusAnchorId: this.selectedId || this.hoveredId,
        calloutAnchorId: this.selectedId || this.hoveredId
      };
      const anchorNode = focusAnchorId ? (styles[focusAnchorId] || this.current?.nodes?.[focusAnchorId]) : null;
      const isHubFocused = anchorNode && (anchorNode.kind === 'project_hub' || anchorNode.kind === 'dashboard');
      const caId = this.calloutAnim?.nodeId || calloutAnchorId;
      const calloutTextP = this.calloutAnim ? this.calloutAnim.curText : (caId ? 1 : 0);

      const CELL = 72;
      const candidates = [];
      const { circles, circleById, circleGrid, maxRadius, screenEdges, edgeGrid } =
        geometry || this.screenGeometry(map, styles, width, height, zoom, CELL);
      for (const ci of circles) {
        const { id, node, nodeAlpha, rWorld, rPx, sx, sy } = ci;
        const active = id === this.hoveredId || id === this.selectedId || id === caId;
        ci.active = active;
        if (nodeAlpha <= 0.05) continue;
        if (sx < -60 || sx > width + 60 || sy < -40 || sy > height + 40) continue;

        // Avoid duplicate label under H2 callout when H2 is drawing a card annotation
        const caNode = caId ? (styles[caId] || this.current?.nodes?.[caId]) : null;
        if (caId && caNode && caNode.kind !== 'project_hub' && id === caId && calloutTextP > 0.15) {
          continue;
        }

        const tier = labelTier(node);
        // CSS pixels already account for DPR. A narrow fit must not unlock
        // tiny identifiers just because its relative zoom is large.
        if (tier && !active && !focus?.has(id) &&
            (!this.tierVisible[tier] || rWorld * zoom < 2.3)) continue;
        const muted = node.historical && !active && !focus?.has(id);
        const revealSub = isHubFocused && node.project === anchorNode.project && tier === 1;
        let alpha = this.labelAlpha(node, zoom, maxWeight, focus) * nodeAlpha * (muted ? 0.78 : 1);
        if (revealSub) alpha = Math.max(alpha, 0.88 * nodeAlpha);
        if (alpha <= 0.05 || (tier && !active && alpha < 0.32)) continue;
        if (tier && !focus) alpha = Math.max(0.84, alpha);

        const fullLabel = this.labelText(node);
        const text = node.kind === 'card' && !active ? (node.code || compactCardLabel(node, fullLabel)) : fullLabel;
        if (!text || text === 'undefined' || text === 'null') continue;

        const font = this.labelFont(node);
        const emphasis = this.labelFocus(id, relZoom, focus);
        candidates.push({
          id, node, tier, text, active, sx, sy, rPx,
          alpha: alpha * font.brightness,
          color: font.weight === '400' ? theme.muted : theme.text,
          fontPx: font.size,
          weight: font.weight,
          order: emphasis ? -emphasis : tier,
          priority: this.labelPriority(node, zoom, focus)
        });
      }

      candidates.sort((a, b) => a.order - b.order || b.priority - a.priority);

      const accepted = [];
      const acceptedGrid = new Map();
      const labelOrigins = new Map();
      const hubRects = new Map();
      const uiZones = this.getUiExcludeZones ? this.getUiExcludeZones() : [];
      const safetyMargin = starTree.STARTREE_CONFIG.titleSafetyMargin;

      const queryNearby = (grid, rect, pad) => {
        const out = [];
        const minGx = Math.floor((rect.left - pad) / CELL);
        const maxGx = Math.floor((rect.right + pad) / CELL);
        const minGy = Math.floor((rect.top - pad) / CELL);
        const maxGy = Math.floor((rect.bottom + pad) / CELL);
        for (let gx = minGx; gx <= maxGx; gx++) {
          for (let gy = minGy; gy <= maxGy; gy++) {
            const b = grid.get(gx + ':' + gy);
            if (b) for (let i = 0; i < b.length; i++) out.push(b[i]);
          }
        }
        return out;
      };

      const pushAccepted = (rect) => {
        accepted.push(rect);
        const minGx = Math.floor(rect.left / CELL);
        const maxGx = Math.floor(rect.right / CELL);
        const minGy = Math.floor(rect.top / CELL);
        const maxGy = Math.floor(rect.bottom / CELL);
        for (let gx = minGx; gx <= maxGx; gx++) {
          for (let gy = minGy; gy <= maxGy; gy++) {
            const k = gx + ':' + gy;
            let b = acceptedGrid.get(k);
            if (!b) { b = []; acceptedGrid.set(k, b); }
            b.push(rect);
          }
        }
      };

      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      for (const candidate of candidates) {
        const { id, node, tier, text, active, fontPx, weight, sx, sy: nodeSy, rPx, alpha } = candidate;
        // Avoid ambiguous stacked codes even when one label flips above its star.
        const col = Math.floor(sx / 8);
        if (tier && !active && labelOrigins.get(col)?.some(y => Math.abs(y - nodeSy) < fontPx + 5)) continue;
        const labelFont = weight + ' ' + fontPx.toFixed(2) + 'px ' + sansFont;
        const codeFontPx = fontPx * 0.92;
        const codeFont = '500 ' + codeFontPx.toFixed(2) + 'px ' + (tier > 0 && node.code ? monoFont : sansFont);
        const prefix = node.code + ' ';
        const split = node.kind === 'card' && node.code && text.startsWith(prefix) && text.length > prefix.length;
        const title = split ? text.slice(prefix.length) : text;

        if ('letterSpacing' in ctx) ctx.letterSpacing = tier === 0 ? '0.04em' : '0px';
        ctx.font = labelFont;
        let textWidth = ctx.measureText(title).width;
        let titleOffset = 0;
        if (split) {
          const spaceWidth = ctx.measureText(' ').width;
          ctx.font = codeFont;
          titleOffset = ctx.measureText(node.code).width + spaceWidth;
          textWidth += titleOffset;
        }

        const off = Math.max(5, rPx) + (tier === 0 ? safetyMargin : 6);
        const rectAt = (lx, ly) => ({ left: lx, top: ly, right: lx + textWidth, bottom: ly + fontPx });
        const anchors = [
          { x: sx - textWidth / 2, y: nodeSy + off },
          { x: sx - textWidth / 2, y: nodeSy - off - fontPx },
          { x: sx + off, y: nodeSy - fontPx / 2 },
          { x: sx - off - textWidth, y: nodeSy - fontPx / 2 }
        ];
        if (tier && !active) {
          anchors.length = 2;
          // A short lateral shift clears a tiny satellite near the end of the line.
          for (const dx of [-8, 8]) {
            anchors.splice(1, 0, { x: anchors[0].x + dx, y: anchors[0].y });
          }
        }
        if (!tier) {
          for (const dy of [off, -off - fontPx, off + 18, -off - fontPx - 18, off + 34, -off - fontPx - 34, off + 50, -off - fontPx - 50]) {
            for (const dx of [0, -textWidth, -textWidth / 2]) {
              anchors.push({ x: sx + dx, y: nodeSy + dy });
            }
          }
        }

        const measureCirclePen = (candRect) => {
          const cPad = tier === 0 ? 5 : 3;
          const nearCircles = queryNearby(circleGrid, candRect, maxRadius + cPad);
          let circlePen = 0;
          for (let ciIdx = 0; ciIdx < nearCircles.length; ciIdx++) {
            const ci = nearCircles[ciIdx];
            if (ci.id === id) continue;
            const dep = starTree.circleOverlapDepth(ci, candRect, cPad + (ci.active ? 4 : 0));
            if (dep > 0) circlePen += dep * 18 + (ci.node.kind === 'project_hub' ? 40 : 12);
          }
          return circlePen;
        };

        let sy = anchors[0].y;
        let drawX = anchors[0].x;
        let rect = null;
        let bestScore = Infinity;

        // Only expand the search when all nearby anchors fail. Dense fans
        // can obscure long project titles on wide canvases too.
        let extra = off + 62;
        const maxExtra = off + Math.min(240, Math.max(112, textWidth));
        for (let ai = 0; ; ai++) {
          if (ai === anchors.length) {
            if (tier || rect || extra > maxExtra) break;
            for (const dx of [0, -32, 32, -64, 64]) {
              const x = clamp(sx - textWidth / 2 + dx, 7, Math.max(7, width - textWidth - 7));
              anchors.push({ x, y: nodeSy - extra - fontPx }, { x, y: nodeSy + extra });
            }
            // A tall fan may have a clear pocket beside it, even where
            // the rows directly above and below the hub are obstructed.
            for (const dy of [0, -32, 32, -64, 64]) {
              const y = nodeSy - fontPx / 2 + dy;
              anchors.push({ x: sx - extra - textWidth, y }, { x: sx + extra, y });
            }
            extra += 10;
          }
          const anchor = anchors[ai];
          const x = clamp(anchor.x, 6, Math.max(6, width - textWidth - 6));
          if (Math.abs(x - anchor.x) > 12) continue;
          const box = rectAt(x, anchor.y);
          if (box.right > width - 6 || box.top < 6 || box.bottom > height - 6) continue;
          if (queryNearby(acceptedGrid, box, 12).some(r => starTree.rectOverlapsRect(box, r, 8, 4))) {
            if (tier && !active) break;
            continue;
          }
          if (uiZones.some(z => starTree.rectOverlapsRect(box, z, 4, 4)) || measureCirclePen(box)) continue;
          let score = ai;
          if (score >= bestScore) break;
          for (const e of edgeGrid ? new Set(queryNearby(edgeGrid, box, 0)) : screenEdges) {
            if (starTree.segmentIntersectsRect(e.x1, e.y1, e.x2, e.y2, box)) score += 9;
            if (score >= bestScore || (tier && score >= 9)) break;
          }
          if (score >= bestScore || (tier && score >= 9)) continue;
          bestScore = score;
          rect = box;
          drawX = x;
          sy = anchor.y;
          if (score === ai) break;
        }

        if (!rect) continue;
        pushAccepted(rect);
        if (tier) {
          if (!labelOrigins.has(col)) labelOrigins.set(col, []);
          labelOrigins.get(col).push(nodeSy);
        }
        if (tier === 0) hubRects.set(id, rect);

        if (split) {
          ctx.font = codeFont;
          if (typeof ctx.strokeText === 'function') {
            ctx.globalAlpha = alpha * 0.80;
            ctx.strokeStyle = theme.bg;
            ctx.lineWidth = 3.0;
            ctx.lineJoin = 'round';
            ctx.strokeText(node.code, drawX, sy);
          }
          ctx.globalAlpha = alpha * 0.78;
          ctx.fillStyle = theme.muted;
          ctx.fillText(node.code, drawX, sy);
        }
        ctx.font = labelFont;
        if (typeof ctx.strokeText === 'function') {
          ctx.globalAlpha = alpha * 0.86;
          ctx.strokeStyle = theme.bg;
          ctx.lineWidth = 3.5;
          ctx.lineJoin = 'round';
          ctx.strokeText(title, drawX + titleOffset, sy);
        }
        ctx.globalAlpha = alpha;
        ctx.fillStyle = candidate.color;
        ctx.fillText(title, drawX + titleOffset, sy);
      }
      if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
      ctx.globalAlpha = 1;
      return { circles, circleById, screenEdges, accepted, hubRects };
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
      this.cancelStarAnim();
      this.hoverCtrl?.destroy();
      this.starTreeSprites?.clear();
      this.calloutAnchorCache?.clear();
      this.projectStats?.clear();
      this._starColorCache = null;
      this.staticPositions = null;
      this.labelGeometry = null;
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
      this.detailEl = null;
      this.detailAccentEl = null;
      this.detailTitleEl = null;
      this.detailPathEl = null;
      this.detailCodeEl = null;
      this.detailStatusEl = null;
      this.windowBlur = null;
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
  withAlpha, projectRingColor, paintGraphGlow, traceGraphArc, strokeGraphRing, circleOverlapsRect, graphLabelOverlaps
};
