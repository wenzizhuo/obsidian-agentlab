'use strict';

/**
 * StarTree（星树）visual configuration, color harmonization, star-core rendering,
 * semantic D3/StarTree status indicators, and H2 astronomical leader-line callouts.
 *
 * Self-contained with zero DOM requirement for unit testing and zero references
 * to any preview directory or private project names.
 */

const TAU = Math.PI * 2;

const STARTREE_THEMES = Object.freeze({
  dark: Object.freeze({
    bg: '#080d18',
    bgEdge: '#04070e',
    text: '#dee5f2',
    muted: '#99aac2',
    border: '#263247',
    accent: '#a3bde6'
  }),
  light: Object.freeze({
    bg: '#f5f7fa',
    bgEdge: '#ebf0f6',
    text: '#17202b',
    muted: '#526074',
    border: '#c5cfe0',
    accent: '#3d5885'
  })
});

const STARTREE_CONFIG = Object.freeze({
  hubScale: 1.06,
  subHubScale: 1.04,
  leafScale: 0.96,
  nodeBrightness: 1.10,
  coreWhiteness: 0.50,
  colorSaturation: 1.10,
  closedBrightness: 0.56,
  glowIntensity: 1.04,
  glowRadius: 1.06,
  starSpikeIntensity: 0.14,
  territoryStrength: 0.18,
  territoryExecCardScale: 0.35,
  edgeWidth: 0.92,
  edgeOpacity: 1.02,
  edgeFade: 0.66,
  edgeCurvature: 0.085,
  titleSize: 13.25,
  titleWeight: 500,
  titleSafetyMargin: 10,
  labelBrightness: 0.93,
  labelDensity: 0.96,
  hoverTitleSize: 11.5,
  hoverCodeSize: 9.8,
  hoverWeight: 400,
  hoverLabelBrightness: 0.95,
  hoverCodeAlphaDark: 0.72,
  hoverCodeAlphaLight: 0.74,
  hoverCodeColorMix: 0.30,
  hoverMaxWidth: 175,
  leaderLength: 18,
  leaderOpacity: 0.55,
  leaderWidth: 0.8,
  leaderGap: 4,
  calloutAnimMs: 160,
  focusAnimMs: 190,
  hoverMicroMs: 95,
  hoverNodeBoost: 1.22,
  hoverNodeScale: 1.09,
  activeRingBrightness: 1.14,
  statusRingRadius: 0.92,
  statusRingWidth: 0.92,
  nonFocusDim: 0.36,
  nonFocusHubTitleMin: 0.44
});

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function hashUnit(key) {
  const str = String(key ?? '');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const COLOR_PARSE_CACHE = new Map();
const WITH_ALPHA_CACHE = new Map();
const MIX_COLOR_CACHE = new Map();
const STAR_COLOR_CACHE = new Map();

function memoPut(cache, key, val, limit) {
  if (cache.size >= limit) cache.clear();
  cache.set(key, val);
  return val;
}

function parseColor(color) {
  const s = String(color || '').trim();
  const cached = COLOR_PARSE_CACHE.get(s);
  if (cached) return cached;
  const hexMatch = /^#([0-9a-f]{6})$/i.exec(s);
  if (hexMatch) {
    const n = parseInt(hexMatch[1], 16);
    return memoPut(COLOR_PARSE_CACHE, s, { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 }, 512);
  }
  const shortHex = /^#([0-9a-f]{3})$/i.exec(s);
  if (shortHex) {
    const h = shortHex[1];
    return memoPut(COLOR_PARSE_CACHE, s, {
      r: parseInt(h[0] + h[0], 16),
      g: parseInt(h[1] + h[1], 16),
      b: parseInt(h[2] + h[2], 16)
    }, 512);
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
  if (rgbMatch) {
    return memoPut(COLOR_PARSE_CACHE, s, {
      r: clamp(Math.round(+rgbMatch[1]), 0, 255),
      g: clamp(Math.round(+rgbMatch[2]), 0, 255),
      b: clamp(Math.round(+rgbMatch[3]), 0, 255)
    }, 512);
  }
  return memoPut(COLOR_PARSE_CACHE, s, { r: 140, g: 155, b: 180 }, 512);
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = (g - b) / d + (g < b ? 6 : 0); break;
      case g: h = (b - r) / d + 2; break;
      case b: h = (r - g) / d + 4; break;
    }
    h /= 6;
  }
  return { h, s, l };
}

function hslToRgb(h, s, l) {
  if (s === 0) {
    const v = Math.round(l * 255);
    return { r: v, g: v, b: v };
  }
  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return {
    r: Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    g: Math.round(hue2rgb(p, q, h) * 255),
    b: Math.round(hue2rgb(p, q, h - 1 / 3) * 255)
  };
}

function withAlpha(color, alpha) {
  const a = clamp(alpha, 0, 1);
  const q = Math.round(a * 1000);
  const key = color + '|' + q;
  const hit = WITH_ALPHA_CACHE.get(key);
  if (hit) return hit;
  const { r, g, b } = parseColor(color);
  return memoPut(WITH_ALPHA_CACHE, key, `rgba(${r},${g},${b},${(q / 1000).toFixed(3)})`, 2048);
}

function mixColor(colorA, colorB, t) {
  const k = clamp(t, 0, 1);
  const q = Math.round(k * 100);
  const key = colorA + '|' + colorB + '|' + q;
  const hit = MIX_COLOR_CACHE.get(key);
  if (hit) return hit;
  const a = parseColor(colorA);
  const b = parseColor(colorB);
  const f = q / 100;
  return memoPut(MIX_COLOR_CACHE, key, `rgb(${Math.round(lerp(a.r, b.r, f))},${Math.round(lerp(a.g, b.g, f))},${Math.round(lerp(a.b, b.b, f))})`, 1024);
}

/**
 * Derive StarTree harmonious color for dark or light mode purely from the node's
 * project/layout color (zero hardcoded project names).
 */
function resolveStarTreeColor(baseColor, dark, cfg = STARTREE_CONFIG) {
  const sat = cfg.colorSaturation ?? 1.10;
  const bri = cfg.nodeBrightness ?? 1.10;
  const key = `${dark ? 1 : 0}|${baseColor}|${sat}|${bri}`;
  const hit = STAR_COLOR_CACHE.get(key);
  if (hit) return hit;
  const { r, g, b } = parseColor(baseColor);
  const hsl = rgbToHsl(r, g, b);
  if (dark) {
    const s = clamp(hsl.s * sat * 1.6, 0, 0.94);
    const l = clamp(hsl.l * bri + (hsl.s > 0.08 ? 0.18 : 0), 0.18, 0.82);
    const out = hslToRgb(hsl.h, s, l);
    return memoPut(STAR_COLOR_CACHE, key, `rgb(${out.r},${out.g},${out.b})`, 256);
  }
  // Light theme: scientific-illustration mineral ink preserving original hue
  const s = clamp(hsl.s > 0.08 ? Math.max(0.46, hsl.s * 1.08) : hsl.s, 0, 0.86);
  const l = clamp(hsl.l * 0.62, 0.28, 0.50);
  const out = hslToRgb(hsl.h, s, l);
  return memoPut(STAR_COLOR_CACHE, key, `rgb(${out.r},${out.g},${out.b})`, 256);
}

function isSubHub(node) {
  if (!node || node.kind !== 'card') return false;
  if (node.adType === 'sub_hub') return true;
  return Boolean(node.depth <= 2 && node.children && node.children.length > 0 && (node.weight || 1) >= 2);
}

function isFailureStatus(status, activity) {
  return (status === 'blocked' && !activity) ||
    status === 'failed' ||
    status === 'orphaned' ||
    status === 'needs_reassignment';
}

function isActivePriorityNode(node) {
  if (!node || node.kind === 'project_hub' || node.kind === 'dashboard' || node.historical) return false;
  if (isFailureStatus(node.status, node.activity)) return true;
  if (node.activity) return true;
  if (node.status === 'completed' && node.reviewStatus && node.reviewStatus !== 'passed') return true;
  return false;
}

function failedTask(node) {
  if (!node || node.historical) return false;
  return node.reviewStatus === 'failed' || isFailureStatus(node.status, node.activity);
}

function pendingReview(node) {
  return node.status === 'completed' && node.reviewStatus !== 'passed' && !failedTask(node);
}

function projectSummary(s, en) {
  const parts = [en ? `Visible tasks ${s.total}` : `可见执行卡 ${s.total}`];
  for (const [key, zh, english] of [
    ['async', '外部运行', 'external'], ['inProgress', '进行中', 'running'],
    ['attention', '待处理', 'attention'], ['completedPending', '待验收', 'awaiting review'],
    ['failed', '异常', 'failed'], ['open', '待开始', 'open']
  ]) {
    if (s[key]) parts.push(s[key] + ' ' + (en ? english : zh));
  }
  return parts.join(' · ');
}

function computeProjectStats(layout) {
  const stats = new Map();
  if (!layout || !layout.nodes) return stats;
  for (const id of Object.keys(layout.nodes)) {
    const n = layout.nodes[id];
    if (!n || !n.project) continue;
    let s = stats.get(n.project);
    if (!s) {
      s = {
        total: 0, active: 0, async: 0, inProgress: 0,
        attention: 0, failed: 0, open: 0, completedPending: 0, historical: 0
      };
      stats.set(n.project, s);
    }
    // Count visible real execution cards only, never ancestor-only bridges.
    if (n.kind !== 'card' || n.virtual || n.bridge || n.adType === 'sub_hub' || n.adType === 'project_hub') continue;
    s.total++;
    if (n.historical) s.historical++;
    else if (failedTask(n)) s.failed++;
    else if (pendingReview(n)) s.completedPending++;
    else if (n.activity === 'async') s.async++;
    else if (n.activity === 'in_progress') s.inProgress++;
    else if (n.activity === 'attention') s.attention++;
    else if (n.activity === 'open') s.open++;
    s.active = s.async + s.inProgress;
  }
  return stats;
}

function nodeVisualRadius(node, zoom = 1, cfg = STARTREE_CONFIG, overrideR) {
  if (!node) return 2.5;
  const rawR = overrideR !== undefined ? overrideR : node.r;
  let r = Number.isFinite(rawR) ? rawR : 4;
  if (node.kind === 'project_hub' || node.kind === 'dashboard') {
    r *= (cfg.hubScale ?? 1.06);
    // Soft asymptotic screen-space cap so zooming in preserves breathing room for spokes & callouts
    const screenR = r * Math.max(0.05, zoom);
    const capStart = 22;
    const capMax = 36;
    if (screenR > capStart) {
      r = (capStart + (capMax - capStart) * (1 - Math.exp(-(screenR - capStart) / 24))) / Math.max(0.2, zoom);
    }
  } else if (isSubHub(node)) {
    r *= (cfg.subHubScale ?? 1.04);
  } else {
    r *= (cfg.leafScale ?? 0.96);
  }
  return Math.max(1.8, r);
}

function cleanTextValue(value) {
  if (value === undefined || value === null) return '';
  const s = String(value).trim();
  if (!s || s === 'undefined' || s === 'null') return '';
  return s;
}

function stripCodeRedundancy(code, rawTitle) {
  let title = cleanTextValue(rawTitle);
  const cleanCode = cleanTextValue(code);
  if (!cleanCode) return title;
  if (title.toLowerCase() === cleanCode.toLowerCase()) return cleanCode;
  if (title.toLowerCase().startsWith(cleanCode.toLowerCase() + ' ')) {
    title = title.slice(cleanCode.length + 1).trim();
  }
  const stem = cleanCode.replace(/^[a-z]+-/i, '');
  if (stem) {
    const re = new RegExp('^' + stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s:：·\\-—_]+', 'i');
    if (re.test(title)) {
      const stripped = title.replace(re, '').trim();
      if (stripped.length >= 2) title = stripped;
    }
  }
  return title || cleanCode;
}

function truncateToPixelWidth(ctx, text, maxPx) {
  const str = cleanTextValue(text);
  if (!str) return '';
  if (!ctx || typeof ctx.measureText !== 'function') return str;
  if (ctx.measureText(str).width <= maxPx) return str;
  const chars = Array.from(str);
  if (chars.length <= 1) return str;
  let lo = 1;
  let hi = chars.length;
  let best = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cand = chars.slice(0, mid).join('').trimEnd() + '…';
    if (ctx.measureText(cand).width <= maxPx) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best || (chars[0] + '…');
}

function rectOverlapsRect(a, b, gapX = 6, gapY = 4) {
  return a.left < b.right + gapX && a.right > b.left - gapX &&
    a.top < b.bottom + gapY && a.bottom > b.top - gapY;
}

function circleOverlapDepth(circle, rect, pad = 2) {
  const cx = clamp(circle.sx, rect.left, rect.right);
  const cy = clamp(circle.sy, rect.top, rect.bottom);
  const dist = Math.hypot(circle.sx - cx, circle.sy - cy);
  const minDist = circle.rPx + pad;
  return dist < minDist ? (minDist - dist) : 0;
}

function segmentIntersectsRect(x1, y1, x2, y2, rect) {
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  if (maxX < rect.left || minX > rect.right || maxY < rect.top || minY > rect.bottom) return false;
  // Separating axis normal to the segment. The two box axes were tested above.
  const dx = x2 - x1, dy = y2 - y1;
  const cross = dx * (rect.top + rect.bottom - 2 * y1) - dy * (rect.left + rect.right - 2 * x1);
  return Math.abs(cross) <= Math.abs(dx) * (rect.bottom - rect.top) + Math.abs(dy) * (rect.right - rect.left);
}

class SpriteCache {
  constructor(limit = 192) {
    this.limit = limit;
    this.map = new Map();
  }

  get(key, buildFn) {
    if (this.map.has(key)) {
      const val = this.map.get(key);
      this.map.delete(key);
      this.map.set(key, val);
      return val;
    }
    const built = buildFn();
    if (!built) return null;
    if (this.map.size >= this.limit) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    this.map.set(key, built);
    return built;
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

function getGlowSprite(sprites, doc, colorHex, innerAlpha, midAlpha, styleKey) {
  if (!sprites || !doc || typeof doc.createElement !== 'function') return null;
  const key = `glow|${styleKey}|${colorHex}|${innerAlpha.toFixed(2)}|${midAlpha.toFixed(2)}`;
  return sprites.get(key, () => {
    const c = doc.createElement('canvas');
    if (!c || typeof c.getContext !== 'function') return null;
    const size = 128;
    c.width = size;
    c.height = size;
    const gctx = c.getContext('2d');
    if (!gctx) return null;
    const half = size / 2;
    const grad = gctx.createRadialGradient(half, half, 0, half, half, half);
    grad.addColorStop(0, withAlpha(colorHex, innerAlpha));
    grad.addColorStop(0.42, withAlpha(colorHex, midAlpha));
    grad.addColorStop(1, withAlpha(colorHex, 0));
    gctx.fillStyle = grad;
    gctx.beginPath();
    gctx.arc(half, half, half, 0, TAU);
    gctx.fill();
    return c;
  });
}

function paintRadialHalo(ctx, x, y, radius, colorHex, innerAlpha, midAlpha, sprites, doc, styleKey) {
  const sprite = getGlowSprite(sprites, doc, colorHex, innerAlpha, midAlpha, styleKey);
  if (sprite && typeof ctx.drawImage === 'function') {
    ctx.drawImage(sprite, x - radius, y - radius, radius * 2, radius * 2);
    return;
  }
  if (typeof ctx.createRadialGradient !== 'function') return;
  const grad = ctx.createRadialGradient(x, y, 0, x, y, radius);
  if (!grad) return;
  grad.addColorStop(0, withAlpha(colorHex, innerAlpha));
  grad.addColorStop(0.42, withAlpha(colorHex, midAlpha));
  grad.addColorStop(1, withAlpha(colorHex, 0));
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, TAU);
  ctx.fill();
}

function drawStarTreeBackground(ctx, width, height, theme) {
  if (typeof ctx.createRadialGradient === 'function') {
    const r = Math.hypot(width, height) * 0.65;
    const grad = ctx.createRadialGradient(width * 0.5, height * 0.48, 0, width * 0.5, height * 0.5, r);
    if (grad) {
      grad.addColorStop(0, theme.bg);
      grad.addColorStop(1, theme.bgEdge || theme.bg);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);
      return;
    }
  }
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);
}

function drawStarTreeTerritoryAndGlows(ctx, state) {
  const {
    layout, posMap, styles, colorsById, theme, dark, zoom,
    renderedBelt, galaxyDragOffset, focusDim, focusWeights,
    focusAnchorId, sprites, doc, cfg = STARTREE_CONFIG
  } = state;
  if (!layout) return;

  const anchorNode = focusAnchorId ? (styles[focusAnchorId] || layout.nodes?.[focusAnchorId]) : null;
  const isHubFocus = anchorNode && (anchorNode.kind === 'project_hub' || anchorNode.kind === 'dashboard');
  const hoveredProject = anchorNode ? anchorNode.project : null;

  // 1. Subtle dashed outer Inbox belt orbit trace
  if (renderedBelt && renderedBelt.innerRx && renderedBelt.outerRx && typeof ctx.stroke === 'function') {
    ctx.save();
    ctx.strokeStyle = withAlpha(theme.muted || '#99aac2', dark ? 0.065 : 0.085);
    ctx.lineWidth = 0.8 / zoom;
    ctx.setLineDash([3 / zoom, 7 / zoom]);
    const rx = (renderedBelt.innerRx + renderedBelt.outerRx) * 0.5;
    const innerRy = Number.isFinite(renderedBelt.innerRy)
      ? renderedBelt.innerRy
      : renderedBelt.outerRy * (renderedBelt.innerRx / Math.max(1, renderedBelt.outerRx));
    const ry = (innerRy + renderedBelt.outerRy) * 0.5;
    if (typeof ctx.ellipse === 'function') {
      ctx.beginPath();
      ctx.ellipse(renderedBelt.cx, renderedBelt.cy, rx, ry, 0, 0, TAU);
      ctx.stroke();
    } else {
      ctx.translate(renderedBelt.cx, renderedBelt.cy);
      ctx.scale(1, ry / Math.max(1, rx));
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, TAU);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 2. Partial territory arcs at rest; smooth orbit reveal when project hub focused,
  //    attenuated to 0.35x when only an execution card inside the project is hovered.
  const terrStr = cfg.territoryStrength ?? 0.18;
  const gInt = cfg.glowIntensity ?? 1.04;
  const gRad = cfg.glowRadius ?? 1.06;
  const nonFocusDim = cfg.nonFocusDim ?? 0.36;

  for (const g of layout.galaxies || []) {
    if (!g || g.kind === 'inbox_belt') continue;
    const hubPos = g.hubId ? posMap[g.hubId] : null;
    const hubNode = g.hubId ? (styles[g.hubId] || layout.nodes?.[g.hubId]) : null;
    const offset = galaxyDragOffset?.clusterId === g.hubId ? galaxyDragOffset : null;
    const gx = hubPos && Number.isFinite(hubPos.x) ? hubPos.x : ((Number.isFinite(g.cx) ? g.cx : 0) + (offset?.dx ?? 0));
    const gy = hubPos && Number.isFinite(hubPos.y) ? hubPos.y : ((Number.isFinite(g.cy) ? g.cy : 0) + (offset?.dy ?? 0));
    const color = (g.hubId && colorsById[g.hubId]) || g.color || theme.accent;

    if (g.kind === 'project' && typeof ctx.stroke === 'function') {
      const isFocusedProj = hoveredProject && hoveredProject === g.project;
      const ringR = Math.max(24, (g.radius || 42) * 1.02);
      const focusBoost = isFocusedProj ? focusDim : 0;
      const seed = hashUnit('terr:' + g.project) * TAU;

      // Full dashed orbit only becomes pronounced on Project Hub focus;
      // on single execution card hover, restrain orbit intensity (0.35x).
      if (focusBoost > 0.05) {
        const orbitMul = isHubFocus ? 1.0 : (cfg.territoryExecCardScale ?? 0.35);
        ctx.save();
        ctx.strokeStyle = withAlpha(color, clamp((0.18 + terrStr * 0.85) * focusBoost * orbitMul, 0.04, 0.44));
        ctx.lineWidth = (isHubFocus ? 0.9 : 0.72) / zoom;
        ctx.setLineDash([5 / zoom, 5 / zoom]);
        ctx.beginPath();
        ctx.arc(gx, gy, ringR, 0, TAU);
        ctx.stroke();
        ctx.restore();
      }

      const restFade = (focusDim > 0.1 && !isFocusedProj) ? 0.42 : (focusDim > 0.1 && isFocusedProj && !isHubFocus ? 0.65 : 1);
      ctx.save();
      ctx.strokeStyle = withAlpha(color, clamp(terrStr * (dark ? 0.52 : 0.60) * restFade, 0.02, 0.32));
      ctx.lineWidth = 0.75 / zoom;
      for (const angOff of [0, Math.PI]) {
        ctx.beginPath();
        ctx.arc(gx, gy, ringR, seed + angOff, seed + angOff + Math.PI * 0.34);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Soft nebula glow (dark mode only, restrained crisp light mode)
    if (dark && gInt > 0.01) {
      const hubW = g.hubId ? (focusWeights.get(g.hubId) || 0) : 0;
      const dimFactor = focusDim > 0.01
        ? lerp(1, hubW > 0.2 ? 1.18 : Math.min(1, nonFocusDim * 1.25), focusDim)
        : 1;
      const isProject = g.kind === 'project';
      const innerA = (isProject ? 0.135 : 0.065) * gInt;
      const midA = (isProject ? 0.040 : 0.020) * gInt;
      const outer = Math.max(36, (g.radius || 64) * 0.82) * gRad;
      ctx.save();
      ctx.globalAlpha = clamp(dimFactor * (hubNode?.alpha ?? 1), 0, 1);
      paintRadialHalo(ctx, gx, gy, outer, color, innerA, midA, sprites, doc, 'gal-st');
      ctx.restore();
    }
  }
  ctx.globalAlpha = 1;
}

function drawStarTreePrimaryEdges(ctx, state) {
  const {
    layout, edges, posMap, styles, colorsById, theme, dark, zoom,
    viewBounds, focusDim, focusWeights, cfg = STARTREE_CONFIG
  } = state;
  if (!layout || !edges) return;

  const lineScale = Math.sqrt(Math.max(0.5, zoom));
  const eWidth = cfg.edgeWidth ?? 0.92;
  const eOpacity = cfg.edgeOpacity ?? 1.02;
  const eFade = cfg.edgeFade ?? 0.66;
  const eCurv = cfg.edgeCurvature ?? 0.085;
  const nonFocusDim = cfg.nonFocusDim ?? 0.36;
  const closedBright = cfg.closedBrightness ?? 0.56;

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    const a = posMap[edge.source];
    const b = posMap[edge.target];
    if (!a || !b) continue;

    if (viewBounds) {
      const minX = Math.min(a.x, b.x);
      const maxX = Math.max(a.x, b.x);
      const minY = Math.min(a.y, b.y);
      const maxY = Math.max(a.y, b.y);
      if (maxX < viewBounds.minX || minX > viewBounds.maxX || maxY < viewBounds.minY || minY > viewBounds.maxY) {
        continue;
      }
    }

    const alphaA = a.alpha === undefined ? 1 : a.alpha;
    const alphaB = b.alpha === undefined ? 1 : b.alpha;
    const fade = edge.fade === undefined ? 1 : edge.fade;
    const visAlpha = Math.min(alphaA, alphaB) * fade;
    if (visAlpha <= 0.03) continue;

    const nodeA = styles[edge.source] || layout.nodes?.[edge.source] || {};
    const nodeB = styles[edge.target] || layout.nodes?.[edge.target] || {};
    const wA = focusWeights.get(edge.source) || 0;
    const wB = focusWeights.get(edge.target) || 0;
    const pairFocus = Math.min(wA, wB);
    const focusMul = focusDim > 0.01
      ? lerp(1, pairFocus > 0.1 ? (1.16 + pairFocus * 0.55) : Math.max(0.14, nonFocusDim * 0.78), focusDim)
      : 1;

    const parentColor = colorsById[edge.source] || nodeA.color || theme.accent;
    const hubEdge = nodeA.kind === 'project_hub' || nodeA.kind === 'dashboard';
    const subEdge = !hubEdge && isSubHub(nodeA);

    const baseAlpha = dark
      ? (hubEdge ? (edge.bridge ? 0.42 : 0.64) : subEdge ? 0.48 : 0.35)
      : (hubEdge ? (edge.bridge ? 0.48 : 0.72) : subEdge ? 0.56 : 0.44);
    const historicalMute = nodeB.historical && pairFocus < 0.2
      ? clamp(closedBright + 0.18, 0.44, 0.90)
      : 1;
    ctx.globalAlpha = clamp(visAlpha * baseAlpha * eOpacity * focusMul * historicalMute, 0, 1);

    let sx = a.x;
    let sy = a.y;
    let tx = b.x;
    let ty = b.y;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;

    const rA = nodeVisualRadius(nodeA, zoom, cfg, a.r) + 0.6 / zoom;
    const rB = nodeVisualRadius(nodeB, zoom, cfg, b.r) + 0.6 / zoom;
    if (dist > rA + rB + 2 / zoom) {
      const ux = dx / dist;
      const uy = dy / dist;
      sx = a.x + ux * rA;
      sy = a.y + uy * rA;
      tx = b.x - ux * rB;
      ty = b.y - uy * rB;
    }

    if (edge.bridge) {
      ctx.strokeStyle = withAlpha(parentColor, 0.55);
      ctx.setLineDash([4 / zoom, 4 / zoom]);
    } else if (typeof ctx.createLinearGradient === 'function') {
      const tailFloor = dark ? 0.18 : 0.28;
      const tailAlpha = clamp(1 - eFade * (hubEdge ? 0.52 : 0.74), tailFloor, 0.94);
      const grad = ctx.createLinearGradient(sx, sy, tx, ty);
      if (grad) {
        grad.addColorStop(0, withAlpha(parentColor, dark ? 0.86 : 0.84));
        grad.addColorStop(1, withAlpha(parentColor, tailAlpha));
        ctx.strokeStyle = grad;
      } else {
        ctx.strokeStyle = withAlpha(parentColor, 0.65);
      }
      ctx.setLineDash([]);
    } else {
      ctx.strokeStyle = withAlpha(parentColor, 0.65);
      ctx.setLineDash([]);
    }

    const minScreenW = hubEdge ? 1.1 : subEdge ? 0.88 : 0.72;
    const rawW = Math.max(minScreenW / zoom, Math.min(2.6, Number.isFinite(edge.width) ? edge.width : 1) / lineScale);
    const hierarchyMul = hubEdge ? 1.08 : subEdge ? 0.80 : 0.60;
    ctx.lineWidth = rawW * hierarchyMul * eWidth;

    ctx.beginPath();
    ctx.moveTo(sx, sy);
    if (eCurv > 0.002 && typeof ctx.quadraticCurveTo === 'function') {
      const sdx = tx - sx;
      const sdy = ty - sy;
      const sdist = Math.hypot(sdx, sdy) || 1;
      const sign = edge._bendSign || (edge._bendSign = hashUnit(edge.source + '>' + edge.target) >= 0.5 ? 1 : -1);
      const bend = Math.min(34, sdist * eCurv) * sign;
      const cx = (sx + tx) * 0.5 - (sdy / sdist) * bend;
      const cy = (sy + ty) * 0.5 + (sdx / sdist) * bend;
      ctx.quadraticCurveTo(cx, cy, tx, ty);
    } else {
      ctx.lineTo(tx, ty);
    }
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
}

// All fields are CSS pixels. The core is invariant across lifecycle changes.
function statusMarker(node, core, cfg = STARTREE_CONFIG) {
  if (node.kind === 'project_hub' || node.kind === 'dashboard' || node.historical ||
      node.adType === 'sub_hub' || node.adType === 'project_hub') return null;
  const failed = failedTask(node);
  const pending = pendingReview(node);
  if (!failed && !pending && !node.bridge && !node.activity) return null;
  const width = clamp(core * 0.54, 0.65, 1.2) * (cfg.statusRingWidth ?? 0.92);
  // At overview scale a subpixel gap blends into the core. Allow a fraction
  // of the stroke width for antialiasing, bounded by the core itself.
  const opticalGap = Math.min(core * 0.48, width * 0.95, Math.max(0, 1.6 - core * 0.28));
  const gap = core * (node.activity === 'async' ? 0.44 : 0.34) * (cfg.statusRingRadius ?? 0.92) + opticalGap;
  const dot = failed || (!pending && !node.bridge && node.activity === 'attention')
    ? Math.min(1.85, core * 0.48) : 0;
  return { gap, width, dot, extent: gap + Math.max(dot, width * 0.8) };
}

function drawStarTreeStatusIndicator(ctx, node, x, y, r, color, baseAlpha, dark, zoom,
    cfg = STARTREE_CONFIG, marker = statusMarker(node, r * zoom, cfg)) {
  if (!marker || marker.hidden) return;
  const actBright = cfg.activeRingBrightness ?? 1.14;
  const ringR = r + marker.gap / zoom;
  const baseW = marker.width / zoom;
  const dash = Math.min(1, ringR * zoom / 3) / zoom;
  const ink = dark ? mixColor(color, '#ffffff', 0.055) : mixColor(color, '#111827', 0.14);
  const hardFailure = failedTask(node);
  if (hardFailure) {
    ctx.globalAlpha = clamp(Math.max(baseAlpha, 0.92), 0, 1);
    ctx.strokeStyle = ink;
    ctx.lineWidth = baseW * 1.35;
    const rr = ringR;
    ctx.beginPath();
    ctx.arc(x, y, rr, 0, TAU);
    ctx.stroke();
    const ax = x + Math.cos(-0.65) * rr;
    const ay = y + Math.sin(-0.65) * rr;
    ctx.fillStyle = dark ? '#F07178' : '#DC2626';
    ctx.beginPath();
    ctx.arc(ax, ay, marker.dot / zoom, 0, TAU);
    ctx.fill();
    return;
  }

  if (node.bridge) {
    ctx.globalAlpha = baseAlpha * 0.78;
    ctx.strokeStyle = withAlpha(color, 0.78);
    ctx.setLineDash([2.5 * dash, 2.5 * dash]);
    ctx.lineWidth = baseW * 0.85;
    ctx.beginPath();
    ctx.arc(x, y, ringR, 0, TAU);
    ctx.stroke();
    ctx.setLineDash([]);
    return;
  }

  const group = node.activity;
  if (!group || pendingReview(node)) {
    if (pendingReview(node)) {
      ctx.globalAlpha = clamp(baseAlpha * 0.92 * actBright, 0, 1);
      ctx.strokeStyle = ink;
      ctx.lineWidth = baseW;
      ctx.beginPath();
      ctx.arc(x, y, ringR, 0, TAU);
      ctx.stroke();
      ctx.fillStyle = ink;
      ctx.beginPath();
      ctx.arc(x, y, r * 0.34, 0, TAU);
      ctx.fill();
    }
    return;
  }

  ctx.globalAlpha = clamp(baseAlpha * actBright, 0, 1);

  if (group === 'open') {
    ctx.strokeStyle = withAlpha(ink, dark ? 0.68 : 0.78);
    ctx.lineWidth = baseW * 0.88;
    ctx.setLineDash([1.7 * dash, 2.3 * dash]);
    ctx.beginPath();
    ctx.arc(x, y, ringR, 0, TAU);
    ctx.stroke();
    ctx.setLineDash([]);
  } else if (group === 'in_progress') {
    ctx.fillStyle = ink;
    ctx.beginPath();
    ctx.arc(x, y, r * 0.44, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = withAlpha(ink, dark ? 0.88 : 0.94);
    ctx.lineWidth = baseW * 1.1;
    ctx.beginPath();
    ctx.arc(x, y, ringR, 0, TAU);
    ctx.stroke();
  } else if (group === 'async') {
    ctx.save();
    ctx.strokeStyle = withAlpha(ink, dark ? 0.94 : 0.95);
    ctx.lineWidth = baseW * 1.1;
    ctx.lineCap = 'round';
    const span = Math.PI * 0.52;
    for (const start of [-0.68, -0.68 + Math.PI]) {
      ctx.beginPath();
      ctx.arc(x, y, ringR, start, start + span);
      ctx.stroke();
    }
    ctx.restore();
  } else if (group === 'attention') {
    ctx.strokeStyle = withAlpha(ink, dark ? 0.88 : 0.94);
    ctx.lineWidth = baseW * 1.1;
    ctx.beginPath();
    ctx.arc(x, y, ringR, -0.22, TAU - 0.95);
    ctx.stroke();
    const dotAngle = -0.58;
    const dx = x + Math.cos(dotAngle) * ringR;
    const dy = y + Math.sin(dotAngle) * ringR;
    ctx.fillStyle = ink;
    ctx.beginPath();
    ctx.arc(dx, dy, marker.dot / zoom, 0, TAU);
    ctx.fill();
  }
}

function drawStarTreeNodes(ctx, state) {
  const {
    posMap, styles, colorsById, theme, dark, zoom,
    viewBounds, hoveredId, selectedId, focusDim, focusWeights,
    hoverMicroId, hoverMicroCur, sprites, doc, cfg = STARTREE_CONFIG
  } = state;

  const coreWhiteness = clamp(cfg.coreWhiteness ?? 0.50, 0.1, 0.95);
  const spikeInt = clamp(cfg.starSpikeIntensity ?? 0.14, 0, 0.6);
  const closedBright = clamp(cfg.closedBrightness ?? 0.56, 0.2, 0.95);
  const nonFocusDim = clamp(cfg.nonFocusDim ?? 0.36, 0.08, 0.68);
  const gInt = cfg.glowIntensity ?? 1.04;
  const gRad = cfg.glowRadius ?? 1.06;
  const hoverBoost = cfg.hoverNodeBoost ?? 1.22;
  const hoverScale = cfg.hoverNodeScale ?? 1.09;

  const buckets = [[], [], [], []];
  for (const id of Object.keys(posMap)) {
    const pos = posMap[id];
    const node = styles[id];
    if (!pos || !node) continue;
    const alpha = pos.alpha === undefined ? 1 : pos.alpha;
    if (alpha <= 0.02) continue;
    if (viewBounds) {
      if (pos.x < viewBounds.minX || pos.x > viewBounds.maxX || pos.y < viewBounds.minY || pos.y > viewBounds.maxY) {
        continue;
      }
    }
    const isHub = node.kind === 'project_hub' || node.kind === 'dashboard';
    const sub = !isHub && isSubHub(node);
    const activeNode = !isHub && !sub && isActivePriorityNode(node);
    const rank = isHub ? 3 : sub ? 2 : activeNode ? 1 : 0;
    buckets[rank].push({ id, pos, node, alpha, isHub, sub, activeNode });
  }

  for (let bIdx = 0; bIdx < 4; bIdx++) {
    const bucket = buckets[bIdx];
    for (let i = 0; i < bucket.length; i++) {
      const { id, pos, node, alpha, isHub, sub, activeNode } = bucket[i];
      const x = pos.x;
      const y = pos.y;
      let r = nodeVisualRadius(node, zoom, cfg, pos.r);

    const microK = id === hoverMicroId ? hoverMicroCur : 0;
    if (microK > 0.01) r *= lerp(1, hoverScale, microK);

    let color = colorsById[id] || theme.accent;
    if (microK > 0.01 && hoverBoost > 1.01) {
      color = mixColor(color, dark ? '#ffffff' : '#111827', clamp((hoverBoost - 1) * 0.65 * microK, 0, 0.45));
    }

    const focusW = focusWeights.get(id) || 0;
    const isAnchor = id === hoveredId || id === selectedId;
    const dimMul = focusDim > 0.01
      ? lerp(1, focusW > 0.05 ? clamp(0.76 + focusW * 0.30, 0.76, 1) : nonFocusDim, focusDim)
      : 1;

    let histMul = 1;
    if (node.historical && !isAnchor && focusW < 0.2) {
      histMul = node.isInbox && node.children && node.children.length > 0
        ? clamp(closedBright + 0.16, 0.55, 0.85)
        : closedBright;
    }
    const baseAlpha = clamp(alpha * (dimMul * histMul + microK * 0.25), 0.08, 1);

    // 1. Node glow (dark mode only, sprite cached)
    if (dark && gInt > 0.02 && (!node.historical || focusW > 0.3 || microK > 0.2)) {
      const haloMul = isHub ? 2.35 : sub ? 1.85 : (activeNode || microK > 0.1) ? 1.95 : 1.35;
      const haloR = Math.max(r * haloMul, r + 2 / zoom) * gRad;
      const peakAlpha = (isHub ? 0.38 : sub ? 0.28 : (activeNode || microK > 0.2 ? 0.28 : 0.15)) * gInt;
      ctx.globalAlpha = baseAlpha;
      paintRadialHalo(ctx, x, y, haloR, color, clamp(peakAlpha, 0, 0.65), clamp(peakAlpha * 0.28, 0, 0.25), sprites, doc, 'nd-st');
    }

    // 2. Node body material (Dark: luminous star-core; Light: crisp scientific illustration)
    ctx.globalAlpha = node.bridge ? baseAlpha * 0.25 : baseAlpha;
    if (!dark) {
      if (isHub) {
        ctx.fillStyle = withAlpha(color, 0.14);
        ctx.beginPath();
        ctx.arc(x, y, r * 1.18, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = withAlpha(color, 0.88);
        ctx.lineWidth = 1.45 / zoom;
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(x, y, r * 0.58, 0, TAU);
        ctx.fill();
      } else if (sub) {
        ctx.fillStyle = mixColor(color, theme.bg, 0.28);
        ctx.beginPath();
        ctx.arc(x, y, r * 0.85, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = withAlpha(color, 0.92);
        ctx.lineWidth = 1.1 / zoom;
        ctx.beginPath();
        ctx.arc(x, y, r * 1.16, 0, TAU);
        ctx.stroke();
      } else {
        ctx.fillStyle = node.isInbox ? withAlpha(color, 0.88) : color;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, TAU);
        ctx.fill();
        if (!node.historical) {
          ctx.strokeStyle = withAlpha(theme.bg, 0.85);
          ctx.lineWidth = 0.7 / zoom;
          ctx.stroke();
        }
      }
    } else if (isHub || sub) {
      const whiteMix = isHub ? coreWhiteness : coreWhiteness * 0.72;
      if (typeof ctx.createRadialGradient === 'function') {
        const grad = ctx.createRadialGradient(x, y, 0, x, y, r);
        if (grad) {
          grad.addColorStop(0, mixColor(color, '#ffffff', whiteMix));
          grad.addColorStop(isHub ? 0.36 : 0.42, color);
          grad.addColorStop(1, mixColor(color, theme.bg, 0.14));
          ctx.fillStyle = grad;
        } else {
          ctx.fillStyle = color;
        }
      } else {
        ctx.fillStyle = color;
      }
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();

      if (isHub) {
        ctx.globalAlpha = baseAlpha * 0.34;
        ctx.strokeStyle = withAlpha(color, 0.80);
        ctx.lineWidth = 0.85 / zoom;
        ctx.beginPath();
        ctx.arc(x, y, r * 1.32, 0, TAU);
        ctx.stroke();

        if (spikeInt > 0.01) {
          const rayLen = r * 1.75;
          ctx.save();
          ctx.globalAlpha = baseAlpha * spikeInt;
          for (const [rx, ry] of [[rayLen, 0], [0, rayLen]]) {
            if (typeof ctx.createLinearGradient === 'function') {
              const rayGrad = ctx.createLinearGradient(x - rx, y - ry, x + rx, y + ry);
              if (rayGrad) {
                rayGrad.addColorStop(0, withAlpha(color, 0));
                rayGrad.addColorStop(0.5, mixColor(color, '#ffffff', 0.68));
                rayGrad.addColorStop(1, withAlpha(color, 0));
                ctx.strokeStyle = rayGrad;
              } else {
                ctx.strokeStyle = withAlpha(color, 0.4);
              }
            } else {
              ctx.strokeStyle = withAlpha(color, 0.4);
            }
            ctx.lineWidth = 0.95 / zoom;
            ctx.beginPath();
            ctx.moveTo(x - rx, y - ry);
            ctx.lineTo(x + rx, y + ry);
            ctx.stroke();
          }
          ctx.restore();
        }
      } else {
        ctx.globalAlpha = baseAlpha * 0.32;
        ctx.strokeStyle = withAlpha(color, 0.72);
        ctx.lineWidth = 0.75 / zoom;
        ctx.beginPath();
        ctx.arc(x, y, r * 1.24, 0, TAU);
        ctx.stroke();
      }
    } else {
      const isAct = isActivePriorityNode(node);
      ctx.fillStyle = node.historical ? color : mixColor(color, '#ffffff', isAct ? 0.24 : 0.16);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
      if (!node.historical && !node.isInbox) {
        ctx.globalAlpha = baseAlpha * (isAct ? 0.78 : 0.56);
        ctx.fillStyle = mixColor(color, '#ffffff', 0.80);
        ctx.beginPath();
        ctx.arc(x, y, r * 0.38, 0, TAU);
        ctx.fill();
      }
    }

    const marker = state.circleById?.get(id)?.marker;
    drawStarTreeStatusIndicator(ctx, node, x, y, r, color, baseAlpha, dark, zoom, cfg, marker);

    // 5. Hover / selected subtle halo
    if (isAnchor) {
      const haloAlpha = id === selectedId ? 0.90 : clamp(0.65 * Math.max(0.28, microK), 0.18, 0.78);
      ctx.globalAlpha = haloAlpha;
      ctx.strokeStyle = mixColor(color, dark ? '#ffffff' : '#111827', 0.14);
      ctx.lineWidth = (id === selectedId ? 1.75 : 1.2) / zoom;
      ctx.beginPath();
      ctx.arc(x, y, r + Math.min(3.6 / zoom, r * 0.85), 0, TAU);
      ctx.stroke();
    }
    }
  }
  ctx.globalAlpha = 1;
}

const LEADER_ANGLES = [
  -0.72,            // NE
  -Math.PI + 0.72,  // NW
  0.72,             // SE
  Math.PI - 0.72,   // SW
  -0.36,            // ENE
  -Math.PI + 0.36,  // WNW
  0.36,             // ESE
  Math.PI - 0.36,   // WSW
  1.15,             // SSE (clears top chrome)
  Math.PI - 1.15,   // SSW (clears top chrome)
  -1.15,            // NNE (clears bottom chrome)
  -Math.PI + 1.15   // NNW (clears bottom chrome)
];

function resolveH2CalloutPlacement(opts) {
  const {
    nodeId, sx, sy, rPx, width, height,
    stemLen, gap, titleSize, codeSize, line2, blockW, shelfLen, isBent,
    circles, screenEdges, accepted, uiZones, pointerScreen, cachedAngleIdx
  } = opts;

  const evalAngle = (angIdx, stemMul = 1) => {
    const ang = LEADER_ANGLES[angIdx];
    const dx = Math.cos(ang);
    const dy = Math.sin(ang);
    const effStem = stemLen * stemMul;
    const sx0 = sx + dx * (rPx + gap);
    const sy0 = sy + dy * (rPx + gap);
    const kx = sx + dx * (rPx + gap + effStem);
    const ky = sy + dy * (rPx + gap + effStem);
    const side = dx >= 0 ? 1 : -1;
    const ex = isBent ? kx + side * shelfLen : kx;

    const textLeft = isBent
      ? (side > 0 ? kx + 2 : kx - shelfLen + 2)
      : (side > 0 ? kx + 4 : kx - blockW - 4);

    const titleTop = isBent
      ? ky - titleSize - 3.5
      : (dy <= 0 ? ky - titleSize - (line2 ? codeSize + 4 : 2) : ky - 2);
    const codeTop = isBent ? ky + 3.5 : titleTop + titleSize + 2.5;

    const rect = {
      left: Math.min(textLeft, ex, kx) - 3,
      right: Math.max(textLeft + blockW, ex, kx) + 3,
      top: Math.min(titleTop, ky) - 3,
      bottom: Math.max(line2 ? codeTop + codeSize : titleTop + titleSize, ky) + 3
    };

    let penalty = angIdx * 0.4 + (stemMul > 1 ? 15 : 0);
    if (rect.left < 8 || rect.right > width - 8 || rect.top < 8 || rect.bottom > height - 8) {
      penalty += 8000;
    }
    for (let i = 0; i < (uiZones ? uiZones.length : 0); i++) {
      if (rectOverlapsRect(rect, uiZones[i], 2, 2)) penalty += 5000;
    }
    for (let i = 0; i < (accepted ? accepted.length : 0); i++) {
      if (rectOverlapsRect(rect, accepted[i], 5, 4)) penalty += 140;
    }
    for (let i = 0; i < (circles ? circles.length : 0); i++) {
      const c = circles[i];
      if (c.id !== nodeId && (c.rPx >= 5 || c.active)) {
        const pad = c.rPx + 2;
        if (segmentIntersectsRect(sx0, sy0, kx, ky, {
          left: c.sx - pad, right: c.sx + pad, top: c.sy - pad, bottom: c.sy + pad
        })) penalty += 1200;
      }
      if (c.sx + c.rPx + 4 < rect.left || c.sx - c.rPx - 4 > rect.right ||
          c.sy + c.rPx + 4 < rect.top || c.sy - c.rPx - 4 > rect.bottom) continue;
      const dep = circleOverlapDepth(c, rect, 4);
      if (dep > 0) {
        const k = c.node?.kind === 'project_hub' ? 420 : isSubHub(c.node) ? 140 : 65;
        penalty += k + dep * 20;
      }
    }
    for (let i = 0; i < (screenEdges ? screenEdges.length : 0); i++) {
      const se = screenEdges[i];
      if (segmentIntersectsRect(se.x1, se.y1, se.x2, se.y2, rect)) {
        penalty += (se.s === nodeId || se.t === nodeId) ? 24 : 10;
      }
    }
    if (pointerScreen) {
      const px = pointerScreen.x;
      const py = pointerScreen.y;
      if (px >= rect.left - 14 && px <= rect.right + 14 && py >= rect.top - 14 && py <= rect.bottom + 14) {
        penalty += 90;
      }
    }
    return { angIdx, sx0, sy0, kx, ky, ex, side, textLeft, titleTop, codeTop, rect, penalty };
  };

  if (cachedAngleIdx !== undefined && cachedAngleIdx !== null) {
    const cached = evalAngle(cachedAngleIdx);
    if (cached.penalty < 280) return cached;
  }

  let best = null;
  let bestP = Infinity;
  for (let idx = 0; idx < LEADER_ANGLES.length; idx++) {
    const cand = evalAngle(idx);
    if (cand.penalty < bestP) {
      bestP = cand.penalty;
      best = cand;
    }
  }
  if (best && best.penalty >= 5000) {
    for (const idx of [8, 9, 10, 11]) {
      const cand = evalAngle(idx, 1.65);
      if (cand.penalty < bestP) {
        bestP = cand.penalty;
        best = cand;
      }
    }
  }
  return best;
}

function drawH2Callout(ctx, state) {
  const {
    node, ci, layout, projectStats, colorsById, theme, dark, lang,
    width, height, lineP, textP, circles, screenEdges, accepted, hubRects,
    uiZones, pointerScreen, calloutAnchorCache, cfg = STARTREE_CONFIG
  } = state;
  if (!node || !ci || (lineP <= 0.02 && textP <= 0.02)) return;

  const nodeColor = colorsById[node.id] || node.color || theme.accent;
  const sansFont = theme.font || '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif';
  const monoFont = '"JetBrains Mono", "Cascadia Mono", "Consolas", ui-monospace, monospace';

  // Project hub: never duplicate project title already rendered on canvas;
  // instead display concise live stats line near the existing title (avoiding circles/edges).
  if (node.kind === 'project_hub' || node.kind === 'dashboard') {
    const pStat = projectStats?.get(node.project);
    const hubRect = hubRects?.get(node.id);
    if (!pStat || !hubRect) return;
    const statStr = projectSummary(pStat, lang === 'en');
    const statPx = clamp((cfg.hoverCodeSize ?? 9.8) + 0.4, 9, 11.2);
    ctx.save();
    ctx.font = `400 ${statPx.toFixed(1)}px ${sansFont}`;
    const statW = ctx.measureText(statStr).width;
    const cx = clamp((hubRect.left + hubRect.right) * 0.5, statW / 2 + 8, width - statW / 2 - 8);
    const tryY = [hubRect.bottom + 3, hubRect.top - statPx - 3];
    let bestY = tryY[0];
    let bestHit = Infinity;
    for (const cy of tryY) {
      const sRect = { left: cx - statW * 0.5 - 3, right: cx + statW * 0.5 + 3, top: cy - 2, bottom: cy + statPx + 2 };
      let hit = (sRect.top < 12 || sRect.bottom > height - 10) ? 500 : 0;
      for (const c of circles || []) {
        if (circleOverlapDepth(c, sRect, 4) > 0) hit += 100;
      }
      for (const se of screenEdges || []) {
        if (segmentIntersectsRect(se.x1, se.y1, se.x2, se.y2, sRect)) hit += 35;
      }
      for (const acc of accepted || []) {
        if (acc !== hubRect && rectOverlapsRect(sRect, acc, 4, 3)) hit += 80;
      }
      if (hit < bestHit) { bestHit = hit; bestY = cy; }
    }
    if (bestHit >= 80 || statW > width - 16) { ctx.restore(); return; }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.globalAlpha = textP * 0.84;
    ctx.strokeStyle = theme.bg;
    ctx.lineWidth = 3.8;
    ctx.lineJoin = 'round';
    ctx.strokeText(statStr, cx, bestY);
    ctx.fillStyle = dark ? mixColor(theme.muted, nodeColor, 0.20) : theme.muted;
    ctx.fillText(statStr, cx, bestY);
    ctx.restore();
    return;
  }

  // Card / Independent task H2 leader-line callout
  const titleSize = cfg.hoverTitleSize ?? 11.5;
  const codeSize = cfg.hoverCodeSize ?? 9.8;
  const weight = String(cfg.hoverWeight ?? 400);
  const bright = cfg.hoverLabelBrightness ?? 0.95;
  const stemLen = cfg.leaderLength ?? 18;
  const gap = cfg.leaderGap ?? 4;
  const lWidth = cfg.leaderWidth ?? 0.8;
  const lOpacity = cfg.leaderOpacity ?? 0.55;

  const titleFont = `${weight} ${titleSize.toFixed(2)}px ${sansFont}`;
  const codeFont = `400 ${codeSize.toFixed(2)}px ${monoFont}`;
  const cleanCode = cleanTextValue(node.code);
  const rawTitle = stripCodeRedundancy(cleanCode, node.title || node.label || node.project) || cleanCode || cleanTextValue(node.project);
  if (!rawTitle) return;

  // Spatial neighborhood filter so 5000-node graphs never do O(N) intersection checks inside 8-dir loop
  const winR = (cfg.hoverMaxWidth ?? 175) + stemLen + 110;
  const localCircles = [];
  for (let i = 0; i < (circles ? circles.length : 0); i++) {
    const c = circles[i];
    if (c.id === node.id) continue;
    if (Math.abs(c.sx - ci.sx) <= winR + c.rPx && Math.abs(c.sy - ci.sy) <= winR + c.rPx) {
      localCircles.push(c);
    }
  }
  const localEdges = [];
  for (let i = 0; i < (screenEdges ? screenEdges.length : 0); i++) {
    const se = screenEdges[i];
    if (Math.max(se.x1, se.x2) >= ci.sx - winR && Math.min(se.x1, se.x2) <= ci.sx + winR &&
        Math.max(se.y1, se.y2) >= ci.sy - winR && Math.min(se.y1, se.y2) <= ci.sy + winR) {
      localEdges.push(se);
    }
  }
  const localAccepted = [];
  for (let i = 0; i < (accepted ? accepted.length : 0); i++) {
    const r = accepted[i];
    if (r.right >= ci.sx - winR && r.left <= ci.sx + winR && r.bottom >= ci.sy - winR && r.top <= ci.sy + winR) {
      localAccepted.push(r);
    }
  }

  ctx.save();
  const buildCalloutFor = (maxW, includeCode) => {
    ctx.font = titleFont;
    const l1 = truncateToPixelWidth(ctx, rawTitle, maxW);
    const tW = ctx.measureText(l1).width;
    let l2 = '';
    let cW = 0;
    if (includeCode && cleanCode && l1.toLowerCase() !== cleanCode.toLowerCase()) {
      ctx.font = codeFont;
      l2 = cleanCode;
      cW = ctx.measureText(l2).width;
    }
    const blkW = Math.max(tW, cW);
    const sLen = Math.max(36, Math.min(maxW + 10, blkW + 6));
    return { l1, tW, l2, cW, blkW, sLen };
  };

  let spec = buildCalloutFor(cfg.hoverMaxWidth ?? 175, true);
  let chosen = resolveH2CalloutPlacement({
    nodeId: node.id,
    sx: ci.sx,
    sy: ci.sy,
    rPx: ci.rPx,
    width,
    height,
    stemLen,
    gap,
    titleSize,
    codeSize,
    line2: spec.l2,
    blockW: spec.blkW,
    shelfLen: spec.sLen,
    isBent: true,
    circles: localCircles,
    screenEdges: localEdges,
    accepted: localAccepted,
    uiZones,
    pointerScreen,
    cachedAngleIdx: calloutAnchorCache?.get(node.id)
  });

  // Space-constrained progressive fallback: drop secondary code line or shorten maxWidth
  if (chosen && chosen.penalty >= 450 && spec.l2) {
    const compactSpec = buildCalloutFor(Math.min(130, cfg.hoverMaxWidth ?? 175), false);
    const compactChosen = resolveH2CalloutPlacement({
      nodeId: node.id,
      sx: ci.sx,
      sy: ci.sy,
      rPx: ci.rPx,
      width,
      height,
      stemLen,
      gap,
      titleSize,
      codeSize,
      line2: '',
      blockW: compactSpec.blkW,
      shelfLen: compactSpec.sLen,
      isBent: true,
      circles: localCircles,
      screenEdges: localEdges,
      accepted: localAccepted,
      uiZones,
      pointerScreen,
      cachedAngleIdx: null
    });
    if (compactChosen && compactChosen.penalty < chosen.penalty) {
      spec = compactSpec;
      chosen = compactChosen;
    }
  }

  if (!chosen) {
    ctx.restore();
    return;
  }
  if (calloutAnchorCache) calloutAnchorCache.set(node.id, chosen.angIdx);

  const leaderInk = mixColor(nodeColor, theme.text, dark ? 0.14 : 0.16);
  const seg1Len = Math.hypot(chosen.kx - chosen.sx0, chosen.ky - chosen.sy0);
  const seg2Len = Math.abs(chosen.ex - chosen.kx);
  const drawLen = (seg1Len + seg2Len) * clamp(lineP, 0, 1);

  ctx.strokeStyle = leaderInk;
  ctx.fillStyle = leaderInk;
  ctx.lineWidth = lWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.globalAlpha = lOpacity * clamp(lineP * 1.4, 0, 1);

  ctx.beginPath();
  ctx.arc(chosen.sx0, chosen.sy0, Math.max(1.1, lWidth * 1.4), 0, TAU);
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(chosen.sx0, chosen.sy0);
  if (drawLen <= seg1Len) {
    const u = seg1Len > 0 ? drawLen / seg1Len : 1;
    ctx.lineTo(lerp(chosen.sx0, chosen.kx, u), lerp(chosen.sy0, chosen.ky, u));
  } else {
    ctx.lineTo(chosen.kx, chosen.ky);
    if (seg2Len > 0) {
      const u2 = clamp((drawLen - seg1Len) / seg2Len, 0, 1);
      ctx.lineTo(lerp(chosen.kx, chosen.ex, u2), chosen.ky);
    }
  }
  ctx.stroke();

  if (textP > 0.02) {
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const tx = chosen.side > 0 ? chosen.textLeft : chosen.textLeft + Math.max(0, spec.sLen - spec.tW - 4);
    const cx = chosen.side > 0 ? chosen.textLeft : chosen.textLeft + Math.max(0, spec.sLen - spec.cW - 4);

    ctx.font = titleFont;
    ctx.globalAlpha = textP * bright * 0.84;
    ctx.strokeStyle = theme.bg;
    ctx.lineWidth = 3.2;
    ctx.lineJoin = 'round';
    ctx.strokeText(spec.l1, tx, chosen.titleTop);

    ctx.globalAlpha = textP * bright;
    ctx.fillStyle = dark ? mixColor(theme.text, '#ffffff', 0.25) : theme.text;
    ctx.fillText(spec.l1, tx, chosen.titleTop);

    if (spec.l2) {
      ctx.font = codeFont;
      const codeAlpha = dark ? (cfg.hoverCodeAlphaDark ?? 0.72) : (cfg.hoverCodeAlphaLight ?? 0.74);
      ctx.globalAlpha = textP * bright * codeAlpha;
      ctx.strokeStyle = theme.bg;
      ctx.lineWidth = 2.8;
      ctx.strokeText(spec.l2, cx, chosen.codeTop);
      ctx.fillStyle = dark
        ? mixColor(theme.muted, mixColor('#ffffff', nodeColor, 0.35), cfg.hoverCodeColorMix ?? 0.30)
        : mixColor(theme.muted, nodeColor, 0.24);
      ctx.fillText(spec.l2, cx, chosen.codeTop);
    }
  }

  ctx.restore();
}

module.exports = {
  STARTREE_CONFIG,
  STARTREE_THEMES,
  SpriteCache,
  clamp,
  lerp,
  hashUnit,
  parseColor,
  withAlpha,
  mixColor,
  resolveStarTreeColor,
  isSubHub,
  isFailureStatus,
  isActivePriorityNode,
  computeProjectStats, projectSummary, failedTask, pendingReview,
  statusMarker, nodeVisualRadius,
  cleanTextValue,
  stripCodeRedundancy,
  truncateToPixelWidth,
  rectOverlapsRect,
  circleOverlapDepth,
  segmentIntersectsRect,
  drawStarTreeBackground,
  drawStarTreeTerritoryAndGlows,
  drawStarTreePrimaryEdges,
  drawStarTreeNodes,
  drawStarTreeStatusIndicator,
  resolveH2CalloutPlacement,
  drawH2Callout
};
