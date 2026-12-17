'use strict';

const PROJECT_GALAXY_PALETTE = ['#B59AF2', '#79B6F2', '#78D5A8', '#E9AC78', '#E787A1', '#67CFD8', '#D6C285', '#9AB4E6'];
const DASHBOARD_COLOR = '#E6C384';
const INBOX_COLOR = '#565F73';
const INBOX_FILTER_KEY = '__inbox__';
const INBOX_BELT_ID = '__inbox_belt__';
const GOLDEN_ANGLE = 2.399963229728653;
const BELT_NODE_GAP = 6.5;
const BELT_PROJECT_GAP = 26;
const DAY_MS = 86_400_000;
const PRESET_DAYS = { '24h': 1, '7d': 7, '30d': 30, '120d': 120, '360d': 360 };
const TAU = 2 * Math.PI;
const FIRST_ANGLE = -Math.PI / 2;
const LOCAL_PADDING = 5.5;
const SUB_GAP = 14;
const CROSS_BRANCH_PADDING = 12;

function isValidCalendarDate(y, m, d, H = 0, M = 0, S = 0) {
  if (m < 1 || m > 12 || d < 1 || d > 31 || H < 0 || H > 23 || M < 0 || M > 59 || S < 0 || S > 59) return false;
  const check = new Date(Date.UTC(y, m - 1, d, H, M, S));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d &&
    check.getUTCHours() === H && check.getUTCMinutes() === M && check.getUTCSeconds() === S;
}

function parseTimestampMs(value, fallbackMs = 0) {
  if (Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : fallbackMs;
  }
  if (typeof value !== 'string') return fallbackMs;
  const str = value.trim().replace(/\s+/g, ' ');
  if (!str) return fallbackMs;
  const local = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(str);
  if (local) {
    const y = +local[1], m = +local[2], d = +local[3];
    const H = +(local[4] || 0), M = +(local[5] || 0), S = +(local[6] || 0);
    if (!isValidCalendarDate(y, m, d, H, M, S)) return fallbackMs;
    const dt = new Date(y, m - 1, d, H, M, S);
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return fallbackMs;
    return dt.getTime();
  }
  const isoParts = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(?:\s*.*)?$/i.exec(str);
  if (isoParts) {
    const y = +isoParts[1], m = +isoParts[2], d = +isoParts[3];
    const H = +(isoParts[4] || 0), M = +(isoParts[5] || 0), S = +(isoParts[6] || 0);
    if (!isValidCalendarDate(y, m, d, H, M, S)) return fallbackMs;
  }
  const slashMdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\s*(.*))?$/.exec(str);
  if (slashMdy) {
    const m = +slashMdy[1], d = +slashMdy[2], y = +slashMdy[3];
    const H = +(slashMdy[4] || 0), M = +(slashMdy[5] || 0), S = +(slashMdy[6] || 0);
    if (!isValidCalendarDate(y, m, d, H, M, S)) return fallbackMs;
    if (!slashMdy[7]) {
      const dt = new Date(y, m - 1, d, H, M, S);
      if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return fallbackMs;
      return dt.getTime();
    }
  }
  const slashYmd = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\s*(.*))?$/.exec(str);
  if (slashYmd) {
    const y = +slashYmd[1], m = +slashYmd[2], d = +slashYmd[3];
    const H = +(slashYmd[4] || 0), M = +(slashYmd[5] || 0), S = +(slashYmd[6] || 0);
    if (!isValidCalendarDate(y, m, d, H, M, S)) return fallbackMs;
    if (!slashYmd[7]) {
      const dt = new Date(y, m - 1, d, H, M, S);
      if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return fallbackMs;
      return dt.getTime();
    }
  }
  const time = Date.parse(str);
  return Number.isFinite(time) ? time : fallbackMs;
}

function norm(path) {
  return String(path ?? '').trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

function filename(path) {
  return norm(path).split('/').pop();
}

function basename(path) {
  return filename(path).replace(/\.md$/i, '');
}

function extractCodeFromPath(filePath) {
  return /^([a-z]{2,4}-[a-z0-9.]+)_/i.exec(basename(filePath))?.[1].toLowerCase() || '';
}

const { lifecycle } = require('../../../.agentdeck/lifecycle.cjs');

function historyKind(fm) {
  if (!fm) return 'current';
  if (fm.ad_type === 'sub_hub') return fm.status === 'archived' ? 'history' : 'current';
  const state = lifecycle({ status: fm.status, reviewStatus: fm.review_status });
  return state.status === 'cancelled' ? 'cancelled' : state.group === 'history' ? 'history' : 'current';
}

function historyOptions(settings = {}, surface = 'graph') {
  const showHistory = surface === 'local' || (surface === 'explorer'
    ? settings.showExplorerHistory !== false : settings.showGraphHistory !== false);
  return { showHistory, showCancelled: settings.showCancelledTasks === true };
}

function hiddenByHistory(fm, options = {}) {
  const kind = historyKind(fm);
  return kind === 'cancelled' ? !options.showCancelled : kind === 'history' && options.showHistory === false;
}

function graphSearch(search, options) {
  // Only manage AgentDeck's trailing filters. Preserve custom text and project queries.
  const cancelled = '-[status:cancelled]';
  const history = '-[status:closed] -[status:archived] -([status:completed] [review_status:passed])';
  let base = String(search || '').trim();
  for (const suffix of [history, cancelled]) {
    if (base === suffix || base.endsWith(' ' + suffix)) base = base.slice(0, -suffix.length).trimEnd();
  }
  return [base, !options.showCancelled && cancelled, !options.showHistory && history].filter(Boolean).join(' ');
}

function isExcludedGraphFile(filePath, frontmatter, options) {
  const path = norm(filePath);
  return !/\.md$/i.test(path) ||
    /^(?:\.obsidian|\.agentdeck)\//i.test(path) ||
    /^(?:AGENTS\.md|CLAUDE\.md|任务索引\.base|Tasks\.base)$/i.test(filename(path)) ||
    /^docs\/\.?demo-vault\/(?:en|zh)\//i.test(path) ||
    /^docs\/(?:en|zh)\/(?:01-quick-start|02-remote-tailscale|03-advanced)\.md$/i.test(path) ||
    hiddenByHistory(frontmatter, options);
}

function classifyNode(item) {
  const path = norm(item.path || item.id);
  const fm = item.frontmatter;
  if (path === '工作台.md' || path === 'Dashboard.md') return 'dashboard';
  if (/^(?:项目|Projects)\/([^/]+)\/\1\.md$/.test(path) || fm?.ad_type === 'project_hub') return 'project_hub';
  if (fm?.ad_type === 'sub_hub' || fm?.code || fm?.task_id || /^(?:.*\/)?[a-z]{2,4}-[a-z0-9.]+_.+\.md$/i.test(path)) return 'card';
  return 'other';
}

function projectFolder(path) {
  return /^(?:项目|Projects)\/([^/]+)\//.exec(path);
}

function clipLabel(text, limit) {
  const points = Array.from(text);
  return points.length > limit ? points.slice(0, limit).join('') + '…' : text;
}

function cardTitle(base, code) {
  const prefix = code + '_';
  return code && base.toLowerCase().startsWith(prefix.toLowerCase()) ? base.slice(prefix.length) : base;
}

function stripLabelPrefix(title, prefix) {
  if (!prefix || !title.toLowerCase().startsWith(prefix.toLowerCase())) return title;
  const rest = title.slice(prefix.length);
  if (!/^[\s:：·\-—_]+/.test(rest)) return title;
  const stripped = rest.replace(/^[\s:：·\-—_]+/, '');
  return Array.from(stripped.replace(/\s+/g, '')).length >= 2 ? stripped : title;
}

function formatShortLabel(item) {
  const path = norm(item.path || item.id);
  const base = basename(item.basename || path);
  const kind = item.kind || classifyNode(item);
  if (kind === 'dashboard' || kind === 'project_hub') return item.label || base;
  if (kind === 'other') return clipLabel(base, 9);

  const pathCode = extractCodeFromPath(path);
  const code = String(item.code || pathCode);
  const project = item.project || projectFolder(path)?.[1];
  let title = String(item.title || cardTitle(base, pathCode || code)).trim();
  title = stripLabelPrefix(title, project);
  title = stripLabelPrefix(title, code.replace(/^[a-z]+-/i, ''));
  const clipped = clipLabel(title.replace(/\s+/g, ''), 7);
  return clipped ? code + ' ' + clipped : (code || base);
}

function compareCodes(a, b) {
  const left = String(a ?? '').toLowerCase();
  const right = String(b ?? '').toLowerCase();
  if (!left || !right) return Number(!left) - Number(!right);
  const aa = left.split('.');
  const bb = right.split('.');
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
    const x = aa[i];
    const y = bb[i];
    if (x === y) continue;
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      const nx = BigInt(x);
      const ny = BigInt(y);
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else {
      const order = x.localeCompare(y, 'en');
      if (order) return order;
    }
  }
  return aa.length - bb.length;
}

function normalizeColor(value) {
  const match = /^#?([a-f0-9]{6})$/i.exec(typeof value === 'string' ? value.trim() : '');
  return match ? '#' + match[1].toUpperCase() : '';
}

function readColorGroupRgb(entry) {
  const raw = entry && typeof entry === 'object'
    ? (entry.color && typeof entry.color === 'object' ? entry.color.rgb : entry.rgb)
    : null;
  return Number.isInteger(raw) && raw >= 0 && raw <= 0xffffff ? raw : null;
}

function resolveProjectColorMap(projects, preset) {
  const groups = preset?.global?.colorGroups;
  const entries = projects.map(({ name, folderPath, graphColor }, index) => {
    const path = norm(folderPath).replace(/\/+$/, '');
    let rgb = null;
    if (path && Array.isArray(groups)) {
      const needle = 'path:"' + path + '/"';
      const group = groups.find((entry) =>
        typeof entry?.query === 'string' && entry.query.includes(needle) && readColorGroupRgb(entry) !== null);
      if (group) rgb = readColorGroupRgb(group);
    }
    const presetColor = rgb !== null ? '#' + rgb.toString(16).padStart(6, '0').toUpperCase() : '';
    return [name, normalizeColor(graphColor) || presetColor || PROJECT_GALAXY_PALETTE[index % PROJECT_GALAXY_PALETTE.length]];
  });
  return { dashboard: DASHBOARD_COLOR, inbox: INBOX_COLOR, projects: Object.fromEntries(entries) };
}

function list(value) {
  return Array.isArray(value) ? value : value == null ? [] : [value];
}

function lookup(table, key) {
  if (table instanceof Map) return table.get(key);
  return table && Object.hasOwn(table, key) ? table[key] : undefined;
}

function referenceKey(value) {
  return norm(norm(value).replace(/^\[\[/, '').replace(/\]\]$/, '').split(/[|#]/, 1)[0]);
}

function indexFirst(index, key, node) {
  if (key && !index.has(key)) index.set(key, node);
}

function buildGraphTopology(items, options = {}) {
  const nodes = Object.create(null);
  const nodeMap = new Map();
  const projectRoot = options.lang === 'zh' ? '项目' : 'Projects';
  const projectMap = new Map();
  const byPath = new Map();
  const byCode = new Map();
  const byAlias = new Map();
  const byTaskId = new Map();
  const byBasename = new Map();

  function addNode(node) {
    nodes[node.id] = node;
    nodeMap.set(node.id, node);
    indexFirst(byPath, node.path, node);
    indexFirst(byPath, node.id, node);
    indexFirst(byCode, node.code.toLowerCase(), node);
    for (const alias of list(node.frontmatter.aliases).concat(list(node.frontmatter.alias))) {
      indexFirst(byAlias, norm(alias).toLowerCase(), node);
    }
    for (const oldPath of list(node.frontmatter.legacy_paths).concat(list(node.frontmatter.initial_card))) {
      indexFirst(byPath, norm(oldPath), node);
      indexFirst(byBasename, basename(oldPath).toLowerCase(), node);
    }
    indexFirst(byTaskId, String(node.frontmatter.task_id || ''), node);
    indexFirst(byTaskId, String(node.dbTaskId || ''), node);
    indexFirst(byBasename, basename(node.path).toLowerCase(), node);
    return node;
  }

  function getProject(name, folderPath) {
    let project = projectMap.get(name);
    if (!project) {
      project = { name, folderPath: folderPath || '', hubId: null };
      projectMap.set(name, project);
    } else if (folderPath && !project.folderPath) {
      project.folderPath = folderPath;
    }
    return project;
  }

  // Retain coordinator ancestors of current cards even when the hub is archived.
  const hubs = new Map();
  const needed = new Set();
  for (const item of items) {
    const fm = item.frontmatter || {};
    if (fm.ad_type !== 'sub_hub') continue;
    for (const key of [fm.code, fm.task_id, ...list(fm.aliases), item.path, basename(item.path || '')]) {
      if (key) hubs.set(String(key).toLowerCase(), fm);
    }
  }
  for (const item of items) {
    if (hiddenByHistory(item.frontmatter, options)) continue;
    let parent = item.frontmatter?.parent;
    while (parent) {
      const hub = hubs.get(referenceKey(parent).toLowerCase());
      if (!hub || needed.has(hub)) break;
      needed.add(hub);
      parent = hub.parent;
    }
  }
  for (const item of items) {
    const path = norm(item.path || item.id);
    const fm = item.frontmatter || {};
    if (isExcludedGraphFile(path, fm, needed.has(fm) ? { ...options, showHistory: true } : options)) continue;
    const id = item.id || path;
    if (nodeMap.has(id)) continue;
    const kind = classifyNode(item);
    if (kind === 'dashboard') continue;
    const folder = projectFolder(path);
    const base = basename(item.basename || path);
    const rawProject = typeof fm.project === 'string' ? fm.project.trim() : '';
    const explicitProject = /^(?:null|none|~)$/i.test(rawProject) ? '' : rawProject;
    const projectName = folder?.[1] || explicitProject || (kind === 'project_hub' ? base : '');
    const project = projectName ? getProject(projectName, folder?.[0].slice(0, -1)) : null;
    const dbTask = lookup(options.dbTasksByPath, path) || lookup(options.dbTasksByPath, item.path) ||
      lookup(options.dbTasksByPath, id);
    const dbTaskId = item.dbTaskId || dbTask?.id;
    const dbById = lookup(options.dbTasksById, dbTaskId);
    const code = String(fm.code || extractCodeFromPath(path)).trim();
    const title = String(fm.title || (kind === 'card' ? cardTitle(base, extractCodeFromPath(path) || code) : base));
    addNode({
      id, path, basename: base, kind, code, title, frontmatter: fm, project: projectName,
      adType: kind === 'project_hub' ? 'project_hub' : fm.ad_type === 'sub_hub' ? 'sub_hub' : kind === 'card' ? 'task' : null,
      status: String(fm.status || ''), historical: historyKind(fm) !== 'current', virtual: false,
      dbTaskId, dbParentId: item.dbParentId || dbTask?.parentId || dbTask?.parent_id ||
        dbById?.parentId || dbById?.parent_id,
      updatedAtMs: parseTimestampMs(fm.updated_at, item.mtime || item.ctime || 0),
      createdAtMs: parseTimestampMs(fm.created_at, item.ctime || item.mtime || 0),
      parentId: null, children: [], isInbox: false
    });
    if (kind === 'project_hub' && project) {
      project.hubId ||= id;
      if (folder) project.folderPath = folder[0].slice(0, -1);
      if (normalizeColor(fm.graph_color)) project.graphColor = fm.graph_color;
    }
    if (explicitProject && explicitProject !== projectName) getProject(explicitProject);
  }

  function addVirtual(id, kind, title, project = '') {
    return addNode({
      id, kind, title, label: title, project, path: '', status: '', code: '', frontmatter: {},
      virtual: true, parentId: null, children: [], isInbox: false, updatedAtMs: 0, createdAtMs: 0
    });
  }

  const projects = [...projectMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.name.localeCompare(b.name, 'en'));
  const projectsWithNodes = new Set([...nodeMap.values()].map((node) => node.project));
  for (const project of projects) {
    project.folderPath ||= projectRoot + '/' + project.name;
    if (!project.hubId && projectsWithNodes.has(project.name)) {
      project.hubId = addVirtual('__hub__/' + project.name, 'project_hub', project.name, project.name).id;
    }
  }

  function resolve(value) {
    const key = referenceKey(value);
    const lower = key.toLowerCase();
    return byPath.get(key) || byPath.get(key + '.md') || byCode.get(lower) ||
      byAlias.get(lower) || byTaskId.get(key) || byBasename.get(basename(key).toLowerCase());
  }

  function resolveDbParent(id) {
    if (!id) return;
    const record = lookup(options.dbTasksById, id);
    return byTaskId.get(String(id)) || resolve(record?.mirrorPath || record?.mirror_path || record?.path) || resolve(id);
  }

  function prefixParent(code) {
    let prefix = code.toLowerCase();
    while (prefix.includes('.')) {
      prefix = prefix.slice(0, prefix.lastIndexOf('.'));
      if (byCode.has(prefix)) return byCode.get(prefix);
    }
  }

  const compareNodes = (a, b) => compareCodes(a.code, b.code) || a.id.localeCompare(b.id, 'en');
  const graphNodes = [...nodeMap.values()].sort(compareNodes);
  function createsCycle(node, candidate) {
    let ancestor = candidate;
    while (ancestor && ancestor !== node) ancestor = nodeMap.get(ancestor.parentId);
    return ancestor === node;
  }

  for (const node of graphNodes) {
    if (node.kind === 'project_hub') continue;
    const hubId = projectMap.get(node.project)?.hubId || null;
    const parentRef = referenceKey(node.frontmatter.parent);
    const explicitParent = /^(?:dashboard|工作台)(?:\.md)?$/i.test(parentRef) ? null : resolve(parentRef);
    const dbParent = resolveDbParent(node.dbParentId);
    // Keep legacy filename inference out of managed execution hierarchies.
    const codeParent = node.frontmatter.task_id ? undefined : prefixParent(node.code);

    const isCard = (cand) => Boolean(cand && cand.kind === 'card');
    const isOther = (cand) => Boolean(cand && cand.kind !== 'project_hub' && cand.kind !== 'card');
    let chosen = null;
    if (explicitParent?.adType === 'sub_hub' && explicitParent.project !== node.project) {
      chosen = null;
    } else if (isCard(explicitParent)) {
      chosen = createsCycle(node, explicitParent) ? null : explicitParent;
    } else if (isCard(dbParent) && dbParent.adType !== 'sub_hub') {
      chosen = createsCycle(node, dbParent) ? null : dbParent;
    } else if (isCard(codeParent) && codeParent.adType !== 'sub_hub' && !createsCycle(node, codeParent)) {
      chosen = codeParent;
    } else if (isOther(explicitParent) && !createsCycle(node, explicitParent)) {
      chosen = explicitParent;
    } else if (isOther(dbParent) && !createsCycle(node, dbParent)) {
      chosen = dbParent;
    } else if (explicitParent?.kind === 'project_hub' && !createsCycle(node, explicitParent)) {
      chosen = explicitParent;
    } else if (dbParent?.kind === 'project_hub' && !createsCycle(node, dbParent)) {
      chosen = dbParent;
    }

    node.parentId = chosen ? chosen.id : hubId;
    node.isInbox = !node.parentId;
  }

  for (const node of graphNodes) {
    if (node.parentId) nodes[node.parentId].children.push(node.id);
  }
  const colors = resolveProjectColorMap(projects, options.preset);
  const primaryEdges = [];
  const layerOrder = graphNodes.filter((node) => node.parentId === null);
  for (let index = 0; index < layerOrder.length; index++) {
    const node = layerOrder[index];
    const parent = nodeMap.get(node.parentId);
    node.depth = parent ? parent.depth + 1 : (node.kind === 'project_hub' ? 0 : 1);
    node.project ||= parent?.project || '';
    node.label ||= formatShortLabel(node);
    node.color = lookup(colors.projects, node.project) || colors.inbox;
    for (const childId of node.children) {
      primaryEdges.push({ source: node.id, target: childId });
      layerOrder.push(nodes[childId]);
    }
  }

  const lateralEdges = [];
  for (const node of graphNodes) {
    for (const relation of ['depends_on', 'derived_from', 'related']) {
      const targets = new Set();
      for (const ref of list(node.frontmatter[relation])) {
        const target = resolve(ref);
        if (!target || target === node || target.id === node.parentId ||
            target.parentId === node.id || targets.has(target.id)) continue;
        targets.add(target.id);
        lateralEdges.push({ source: node.id, target: target.id, relation });
      }
    }
  }
  return { dashboardId: null, nodes, nodeMap, primaryEdges, lateralEdges, projects, colors };
}

function computeNodeRadius(node, weight) {
  if (node.kind === 'project_hub') return Math.min(26, 4.6 + 2.38 * Math.pow(Math.max(1, weight), 0.49));
  const depth = Math.max(1, Number.isFinite(node.depth) ? node.depth : 1);
  const leafRadius = Math.max(2.2, 3.2 * Math.pow(0.84, depth - 1));
  const decay = Math.pow(0.76, depth - 1);
  const cap = Math.max(leafRadius, 11.5 * decay);
  return weight <= 1 ? leafRadius : Math.min(cap, leafRadius + 2.1 * Math.pow(weight - 1, 0.48) * decay);
}

function computeEdgeWidth(parentWeight, childWeight, sourceR, targetR) {
  const base = Math.min(2.6, 0.7 + 0.35 * Math.log2(1 + Math.max(1, childWeight)));
  if (!Number.isFinite(sourceR) || !Number.isFinite(targetR)) return base;
  return Math.min(base, Math.max(0.65, Math.min(sourceR, targetR) * 0.42));
}

function applyTimeFilter(topology, filter = {}) {
  const {
    preset = 'all', timeField = 'updated_at', nowMs = Date.now(), fromMs = null, toMs = null, projects, includeHubId
  } = filter;
  const { nodes, primaryEdges, lateralEdges } = topology;
  const allowed = new Set(Array.isArray(projects) ? projects : []);
  const inScope = (node) => !allowed.size || allowed.has(node.project || INBOX_FILTER_KEY);
  const all = preset !== 'custom' && !Object.hasOwn(PRESET_DAYS, preset);
  const start = preset === 'custom' ? fromMs ?? -Infinity : nowMs - PRESET_DAYS[preset] * DAY_MS;
  const end = preset === 'custom' ? toMs ?? Infinity : nowMs;
  const timeKey = timeField === 'created_at' ? 'createdAtMs' : 'updatedAtMs';
  const matches = (node) => node[timeKey] >= start && node[timeKey] <= end;
  const visibleNodeIds = new Set();
  const matchedNodeIds = new Set();
  const bridgeNodeIds = new Set();
  const allNodes = Object.values(nodes);
  for (const node of allNodes) {
    if (node.kind !== 'project_hub' && inScope(node) && (all || matches(node))) {
      matchedNodeIds.add(node.id);
      for (let current = node; current && !visibleNodeIds.has(current.id); current = nodes[current.parentId]) {
        if (current.kind === 'project_hub' && !inScope(current)) break;
        visibleNodeIds.add(current.id);
      }
    }
  }

  const requestedHub = nodes[includeHubId];
  if (requestedHub?.kind === 'project_hub' && inScope(requestedHub)) visibleNodeIds.add(requestedHub.id);

  const weights = Object.create(null);
  const visibleNodes = allNodes.filter((node) => visibleNodeIds.has(node.id)).sort((a, b) => b.depth - a.depth);
  for (const node of visibleNodes) {
    if (node.kind === 'project_hub' && (all || (!node.virtual && matches(node)))) matchedNodeIds.add(node.id);
    if (!matchedNodeIds.has(node.id)) bridgeNodeIds.add(node.id);
    weights[node.id] = 1 + node.children.reduce((sum, id) => sum + (weights[id] || 0), 0);
  }
  const isVisible = ({ source, target }) => visibleNodeIds.has(source) && visibleNodeIds.has(target);
  return {
    visibleNodeIds, bridgeNodeIds, matchedNodeIds, weights,
    visiblePrimaryEdges: primaryEdges.filter(isVisible),
    visibleLateralEdges: lateralEdges.filter((edge) => edge.relation !== 'related' && isVisible(edge)),
    stats: { total: allNodes.length, visible: visibleNodeIds.size, matched: matchedNodeIds.size, bridges: bridgeNodeIds.size }
  };
}

function hashUnit(key) {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  hash = Math.imul(hash ^ (hash >>> 15), 0x846ca68b);
  return ((hash ^ (hash >>> 16)) >>> 0) / 0x100000000;
}

function forEachPair(bodies, visit) {
  for (let i = 0; i < bodies.length; i++) {
    for (let j = i + 1; j < bodies.length; j++) {
      const a = bodies[i];
      const b = bodies[j];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const distance = Math.hypot(dx, dy);
      if (distance > 0) {
        visit(a, b, distance, dx / distance, dy / distance);
      } else {
        const angle = TAU * hashUnit(a.id + '\0' + b.id);
        visit(a, b, 0, Math.cos(angle), Math.sin(angle));
      }
    }
  }
}

function pushPair(a, b, ux, uy, force) {
  a.vx -= ux * force;
  a.vy -= uy * force;
  b.vx += ux * force;
  b.vy += uy * force;
}

function pullEdge(parent, child, restLength, springK) {
  const dx = child.x - parent.x;
  const dy = child.y - parent.y;
  const distance = Math.hypot(dx, dy);
  if (distance > 0) pushPair(parent, child, dx / distance, dy / distance, (restLength - distance) * springK);
}

function integrate(node, damping, maxStep) {
  const speed = Math.hypot(node.vx, node.vy) * damping;
  const scale = speed > maxStep ? damping * maxStep / speed : damping;
  node.vx *= scale;
  node.vy *= scale;
  node.x += node.vx;
  node.y += node.vy;
}

function polishSeparation(bodies, clearance, iterations, anchor = null, constrain = null, {
  tolerance = 0, finish = null
} = {}) {
  for (let iteration = 0; iteration < iterations; iteration++) {
    let moved = false;
    forEachPair(bodies, (a, b, distance, ux, uy) => {
      const overlap = clearance(a, b) - distance;
      if (overlap <= tolerance) return;
      const correction = overlap + 4 * tolerance;
      const aShare = a === anchor ? 0 : b === anchor ? 1 : a.r <= b.r ? 0.65 : 0.35;
      a.x -= ux * correction * aShare;
      a.y -= uy * correction * aShare;
      b.x += ux * correction * (1 - aShare);
      b.y += uy * correction * (1 - aShare);
      moved = true;
    });
    if (!moved) return;
    if (constrain) bodies.forEach(constrain);
  }

  // In a crowded pocket, a late correction can reopen an earlier pair.
  if (finish) {
    finish(bodies, clearance, anchor);
    return;
  }
  let scale = 1;
  forEachPair(bodies, (a, b, distance) => {
    scale = Math.max(scale, clearance(a, b) / Math.max(distance, Number.EPSILON));
  });
  if (scale > 1) {
    const cx = constrain ? 0 : anchor?.x ?? 0;
    const cy = constrain ? 0 : anchor?.y ?? 0;
    for (const body of bodies) {
      body.x = cx + (body.x - cx) * scale;
      body.y = cy + (body.y - cy) * scale;
    }
  }
}

function finishManualSeparation(bodies, clearance, anchor = null) {
  const ordered = anchor ? [anchor, ...bodies.filter((body) => body !== anchor)] : bodies;
  const placed = [];
  for (const body of ordered) {
    const intervals = [];
    for (const other of placed) {
      const gap = clearance(body, other);
      const dy = Math.abs(body.y - other.y);
      if (dy >= gap) continue;
      const halfWidth = Math.sqrt((gap - dy) * (gap + dy));
      intervals.push([other.x - halfWidth, other.x + halfWidth]);
    }
    // Move only bodies inside a forbidden interval and preserve all previously cleared centers.
    intervals.sort((a, b) => a[0] - b[0]);
    for (const [left, right] of intervals) {
      if (body.x > left && body.x < right) body.x = right;
    }
    placed.push(body);
  }
}

// Shift siblings toward the roomier side before growing their children.
// Open fans keep both end rays. Closed rings also compare across the seam.
function staggerSiblings(parent, kids, closed) {
  const count = kids.length;
  if (count < 2) return;
  const radii = kids.map(n => Math.hypot(n.x - parent.x, n.y - parent.y));
  const gaps = kids.map((n, i) => {
    const b = kids[(i + 1) % count];
    return Math.hypot(n.x - b.x, n.y - b.y) - n.r - b.r;
  });
  for (const [i, n] of kids.entries()) {
    const prev = (i + count - 1) % count, next = (i + 1) % count;
    const r = radii[i];
    const turn = !closed && (!i || i === count - 1) ? 0 :
      Math.max(-0.10, Math.min(0.10, (gaps[i] - gaps[prev]) * 0.32 / r));
    const angle = Math.atan2(n.y - parent.y, n.x - parent.x) + turn;
    const near = Math.min(gaps[prev], gaps[i]);
    const offset = Math.max(0, Math.min(3.5, (12 - near) * 0.15));
    const outward = r > (radii[prev] + radii[next]) / 2 || (r === radii[prev] && i % 2);
    const length = Math.max(parent.r + n.r + 7, r + (outward ? offset : -offset));
    n.x = parent.x + length * Math.cos(angle);
    n.y = parent.y + length * Math.sin(angle);
    if (closed) n.restLength = length;
  }
}

function seedInboxDescendants(roots, childrenOf, clusterId) {
  const members = [...roots];
  const links = [];
  for (const root of roots) root.clusterId = clusterId;
  for (let i = 0; i < members.length; i++) {
    const parent = members[i];
    const children = childrenOf(parent);
    const phase = TAU * hashUnit('phase:' + parent.id);
    for (const [index, child] of children.entries()) {
      const angle = phase + TAU * index / children.length + 0.48 * (hashUnit('angle:' + child.id) - 0.5);
      const jitter = hashUnit('length:' + child.id);
      const offset = 13 + 4 * jitter + 4 * Math.sqrt(child.weight - 1);
      child.restLength = parent.r + child.r + offset;
      child.x = parent.x + child.restLength * Math.cos(angle);
      child.y = parent.y + child.restLength * Math.sin(angle);
      child.clusterId = clusterId;
      members.push(child);
      links.push({ parent, child });
    }
    staggerSiblings(parent, children, true);
  }
  return { members, links };
}

function repelNodes(a, b, distance, ux, uy, padding, strength = 1) {
  const minDist = a.r + b.r + padding;
  const range = 3 * minDist;
  if (distance >= range) return;
  const repulsion = 0.045 * minDist ** 2 / Math.max(distance, 0.4 * minDist) * (1 - distance / range);
  const overlap = Math.max(0, minDist - distance);
  pushPair(a, b, ux, uy, strength * (repulsion + 0.18 * overlap));
}

function relaxLocal(members, links, anchor, ageTargets) {
  const inbox = !anchor;
  const iterations = inbox ? 60 : 55;
  const padding = inbox ? 7 : LOCAL_PADDING;
  for (let iteration = 0; iteration < iterations; iteration++) {
    for (const node of members) {
      const ageTarget = ageTargets?.get(node.id);
      const distance = Math.hypot(node.x, node.y);
      const pull = ageTarget === undefined ? 0.008 : 0.12 * (1 - ageTarget / Math.max(distance, 1));
      node.vx -= node.x * pull;
      node.vy -= node.y * pull;
    }
    for (const { parent, child } of links) pullEdge(parent, child, child.restLength, inbox ? 0.17 : 0.13);
    forEachPair(members, (a, b, distance, ux, uy) => {
      repelNodes(a, b, distance, ux, uy, padding);
    });
    const cooling = 1 - iteration / iterations;
    for (const node of members) {
      if (node === anchor) {
        node.vx = 0;
        node.vy = 0;
      } else {
        integrate(node, 0.40 + 0.33 * cooling, 1 + 11 * cooling);
      }
    }
  }
  polishSeparation(members, (a, b) => a.r + b.r + (inbox ? 1 : LOCAL_PADDING), 8, anchor);
}

function memberRadius(members, x = 0, y = 0) {
  return members.reduce((max, node) => Math.max(max, Math.hypot(node.x - x, node.y - y) + node.r), 0);
}

function makeInboxGalaxy(roots, childrenOf, id, angle) {
  const ageTargets = new Map();
  const weight = roots.reduce((sum, root) => sum + root.weight, 0);
  const outer = Math.max(32, 12.5 * Math.sqrt(weight));
  for (const [rank, node] of roots.entries()) {
    const age = rank / Math.max(1, roots.length - 1);
    const distance = roots.length === 1 ? 0 : 6 + age * outer + 8 * (hashUnit('age:' + node.id) - 0.5);
    const theta = TAU * hashUnit('inbox:' + node.id);
    ageTargets.set(node.id, distance);
    node.x = distance * Math.cos(theta);
    node.y = distance * Math.sin(theta);
  }
  const { members, links } = seedInboxDescendants(roots, childrenOf, id);
  relaxLocal(members, links, null, ageTargets);
  return { id, hub: null, members, weight, angle, r: memberRadius(members), x: 0, y: 0, vx: 0, vy: 0 };
}

function inboxAngle(node, rank) {
  return FIRST_ANGLE + (rank * GOLDEN_ANGLE) % TAU + 0.22 * (hashUnit('belt-a:' + node.id) - 0.5);
}

function rotateBeltPosition(x, y, belt, angle) {
  const k = belt.outerRy / Math.max(1, belt.outerRx);
  const ux = x - belt.cx;
  const uy = (y - belt.cy) / k;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    x: belt.cx + ux * cos - uy * sin,
    y: belt.cy + (ux * sin + uy * cos) * k
  };
}

function seedInboxField(roots, childrenOf, id, position) {
  const branches = [];
  const members = [];
  const links = [];
  for (const [rank, root] of roots.entries()) {
    const branch = seedInboxDescendants([root], childrenOf, id);
    if (branch.links.length) relaxLocal(branch.members, branch.links, root);
    const { x, y } = position(root, rank);
    for (const node of branch.members) {
      node.x += x;
      node.y += y;
    }
    branches.push(branch.members);
    members.push(...branch.members);
    links.push(...branch.links);
  }
  return { branches, members, links };
}

function relaxInboxField(roots, field, constrain) {
  const { members, links } = field;
  const homes = roots.map((node) => ({ node, x: node.x, y: node.y }));
  for (let iteration = 0; iteration < 28; iteration++) {
    for (const { node, x, y } of homes) {
      node.vx -= 0.05 * (node.x - x);
      node.vy -= 0.05 * (node.y - y);
    }
    for (const { parent, child } of links) pullEdge(parent, child, child.restLength, 0.12);
    forEachPair(members, (a, b, distance, ux, uy) => {
      repelNodes(a, b, distance, ux, uy, BELT_NODE_GAP, 0.8);
    });
    for (const node of members) {
      integrate(node, 0.54, 7);
      if (constrain) constrain(node);
    }
  }
  // The cushion keeps the requested gap intact after the final centering translation.
  polishSeparation(members, (a, b) => a.r + b.r + BELT_NODE_GAP + 0.02, 32, null, constrain);
}

function widenBelt(field, rx, ry, innerRx, k) {
  const { members, branches } = field;
  const { left, right, top, bottom } = diskBounds(members);
  const minX = Math.min(-rx, left.x - left.r);
  const maxX = Math.max(rx, right.x + right.r);
  const minY = Math.min(-ry, top.y - top.r);
  const maxY = Math.max(ry, bottom.y + bottom.r);
  const targetWidth = 1.25 * (maxY - minY);
  if (maxX - minX >= targetWidth) return;

  // Move an outer branch sideways as a unit to keep a sparse belt compact and its links intact.
  const shifts = [left, right].map((extreme, index) => {
    const direction = index === 0 ? -1 : 1;
    const branch = branches.find((nodes) => nodes.includes(extreme));
    const moving = new Set(branch);
    const neighbors = members.filter((node) => !moving.has(node));
    // One branch may span both extremes. Measure the opposite edge using stationary nodes.
    const fixedEdge = neighbors.reduce((edge, node) => Math.min(edge, direction * node.x - node.r), -rx);
    const shift = fixedEdge + targetWidth - (direction * extreme.x + extreme.r);
    return { shift, direction, branch, neighbors };
  });
  const { shift: minimum, direction, branch, neighbors } = shifts[0].shift <= shifts[1].shift ? shifts[0] : shifts[1];
  let shift = minimum + 0.02;
  for (const node of branch) {
    const dyFromCenter = node.y / k;
    const rim = innerRx + node.r / k;
    if (Math.abs(dyFromCenter) < rim) {
      shift = Math.max(shift, Math.sqrt(rim ** 2 - dyFromCenter ** 2) - direction * node.x);
    }
    for (const other of neighbors) {
      const dy = (node.y - other.y) / k;
      const clearance = (node.r + other.r + BELT_NODE_GAP + 0.02) / k;
      if (Math.abs(dy) < clearance) {
        shift = Math.max(shift, direction * (other.x - node.x) + Math.sqrt(clearance ** 2 - dy ** 2));
      }
    }
  }
  for (const node of branch) node.x += direction * shift;
}

function makeInboxBelt(roots, childrenOf, projects, manual = false) {
  const { left, right, top, bottom } = diskBounds(projects.flatMap((project) => project.members));
  const minX = left.x - left.r;
  const maxX = right.x + right.r;
  const minY = top.y - top.r;
  const maxY = bottom.y + bottom.r;
  const x = (minX + maxX) / 2;
  const y = (minY + maxY) / 2;
  const rx = (maxX - minX) / 2;
  const ry = (maxY - minY) / 2;
  const aspect = Math.max(manual ? 1 / 1.65 : 1.38, Math.min(1.65, rx / Math.max(1, ry)));
  const k = 1 / aspect;
  const minAxisScale = Math.min(1, k);
  let innerRx = Math.max(rx, ry * aspect) + 30;
  const rimSamples = 32;
  for (const project of projects) {
    const radius = memberRadius(project.members, project.x, project.y) + BELT_PROJECT_GAP;
    // The sampled vertices form a circumscribed polygon. The convex elliptical
    // norm at its vertices bounds the entire disk, including between samples.
    const vertexRadius = radius / Math.cos(Math.PI / rimSamples);
    for (let i = 0; i < rimSamples; i++) {
      const angle = TAU * i / rimSamples;
      const px = project.x - x + vertexRadius * Math.cos(angle);
      const py = project.y - y + vertexRadius * Math.sin(angle);
      innerRx = Math.max(innerRx, Math.hypot(px, py / k) + 0.02);
    }
  }
  const innerRy = innerRx * k;
  const weight = roots.reduce((sum, root) => sum + root.weight, 0);
  const band = Math.max(44, Math.min(82, 24 + 4.8 * Math.sqrt(weight)));

  const field = seedInboxField(roots, childrenOf, INBOX_BELT_ID, (node, rank) => {
    const theta = inboxAngle(node, rank);
    const age = rank / Math.max(1, roots.length - 1);
    const offset = (0.10 + 0.78 * age) * band + 0.22 * band * (hashUnit('belt-r:' + node.id) - 0.5);
    const radial = Math.max(0, Math.min(band * 1.05, offset));
    const orbit = innerRx + node.r / minAxisScale + radial;
    return { x: orbit * Math.cos(theta), y: orbit * k * Math.sin(theta) };
  });
  const clearRim = (node) => {
    const radius = Math.hypot(node.x, node.y);
    const minimum = innerRx + node.r / minAxisScale;
    if (radius >= minimum) return;
    const angle = radius ? Math.atan2(node.y, node.x) : TAU * hashUnit('belt-clearance:' + node.id);
    node.x = minimum * Math.cos(angle);
    node.y = minimum * Math.sin(angle);
  };
  relaxInboxField(roots, field, (node) => {
    node.y /= k;
    clearRim(node);
    node.y *= k;
  });
  // Multiply the invariant circularized distance by the shorter axis scale
  // to get its minimum world-space separation over a full orbit.
  for (const node of field.members) node.y /= k;
  polishSeparation(field.members, (a, b) => (a.r + b.r + BELT_NODE_GAP + 0.02) / minAxisScale, 32, null, clearRim);
  for (const node of field.members) node.y *= k;
  if (!manual) widenBelt(field, rx, ry, innerRx, k);
  return {
    id: INBOX_BELT_ID, kind: 'inbox_belt', hub: null, members: field.members, weight: field.members.length,
    x, y, innerRx, innerRy, outerRx: innerRx + band, outerRy: (innerRx + band) * k
  };
}

function makeInboxCloud(roots, childrenOf) {
  const id = '__inbox__/0';
  const weight = roots.reduce((sum, root) => sum + root.weight, 0);
  const field = seedInboxField(roots, childrenOf, id, (node, rank) => {
    const theta = inboxAngle(node, rank);
    const radius = 11 * Math.sqrt(weight * rank / Math.max(1, roots.length - 1));
    return { x: radius * Math.cos(theta) * 1.2, y: radius * Math.sin(theta) / 1.2 };
  });
  relaxInboxField(roots, field);
  const { left, right, top, bottom } = diskBounds(field.members);
  const aspect = (right.x + right.r - left.x + left.r) / (bottom.y + bottom.r - top.y + top.r);
  if (field.members.length > 1) {
    for (const node of field.members) {
      node.x *= Math.max(1, 1.45 / aspect);
      node.y *= Math.max(1, aspect / 1.45);
    }
  }
  return { id, hub: null, members: field.members, weight, x: 0, y: 0 };
}

function placeSubGalaxies(branches, belt) {
  const iterations = 75;
  for (const branch of branches) {
    branch.orbit = belt.r + branch.r + 10 + Math.min(11, branch.members.length) * hashUnit('rad:' + branch.id);
    branch.x = branch.orbit * Math.cos(branch.angle);
    branch.y = branch.orbit * Math.sin(branch.angle);
  }
  for (let iteration = 0; iteration < iterations; iteration++) {
    for (const branch of branches) {
      const distance = Math.hypot(branch.x, branch.y);
      const pull = 0.06 * (1 - branch.orbit / Math.max(1, distance));
      const ux = Math.cos(branch.angle);
      const uy = Math.sin(branch.angle);
      const torque = 0.045 * (branch.x * uy - branch.y * ux);
      branch.vx -= pull * branch.x + torque * uy;
      branch.vy -= pull * branch.y - torque * ux;
    }
    forEachPair([belt, ...branches], (a, b, distance, ux, uy) => {
      const gap = a === belt ? 4 : SUB_GAP;
      const compression = a.r + b.r + gap - distance;
      if (compression > 0) pushPair(a, b, ux, uy, 0.24 * compression);
    });
    const cooling = 1 - iteration / iterations;
    for (const branch of branches) {
      integrate(branch, 0.47 + 0.28 * cooling, 1 + 12 * cooling);
      keepProjectOrder(branch);
    }
  }
}

function separateSubGalaxies(branches, belt) {
  polishSeparation([belt, ...branches], (a, b) => a.r + b.r + (a === belt ? CROSS_BRANCH_PADDING : SUB_GAP),
    12, belt, keepProjectOrder);

  // Nudge branches apart if a Hub->A ray passes too close to another branch B's territory.
  for (let pass = 0; pass < 8; pass++) {
    let adjusted = false;
    for (const a of branches) {
      const lenSq = a.x * a.x + a.y * a.y;
      if (lenSq < 1e-6) continue;
      for (const b of branches) {
        if (a === b) continue;
        const t = Math.max(0, Math.min(1, (b.x * a.x + b.y * a.y) / lenSq));
        const px = b.x - t * a.x;
        const py = b.y - t * a.y;
        const dist = Math.hypot(px, py);
        const need = b.r + 4;
        if (dist < need) {
          adjusted = true;
          const dirX = dist > 1e-6 ? px / dist : -a.y / Math.sqrt(lenSq);
          const dirY = dist > 1e-6 ? py / dist : a.x / Math.sqrt(lenSq);
          const push = (need - dist) * 0.55;
          b.x += dirX * push;
          b.y += dirY * push;
          a.x -= dirX * push * 0.45;
          a.y -= dirY * push * 0.45;
          keepProjectOrder(a);
          keepProjectOrder(b);
        }
      }
    }
    if (!adjusted) break;
    polishSeparation([belt, ...branches], (a, b) => a.r + b.r + (a === belt ? CROSS_BRANCH_PADDING : SUB_GAP),
      6, belt, keepProjectOrder);
  }

  // Unequal disks can clear each other while an outer child crosses the bisector of two parents
  // or a straight Hub->parent ray grazes a neighboring branch's bounding disk.
  let scale = 1;
  forEachPair(branches, (a, b, distance, ux, uy) => {
    for (const node of a.members) {
      const projection = (node.x - a.parent.x) * ux + (node.y - a.parent.y) * uy;
      scale = Math.max(scale, (2 * projection + 0.1) / distance);
    }
    for (const node of b.members) {
      const projection = (node.x - b.parent.x) * ux + (node.y - b.parent.y) * uy;
      scale = Math.max(scale, (-2 * projection + 0.1) / distance);
    }
  });
  for (const a of branches) {
    const lenSq = a.x * a.x + a.y * a.y;
    if (lenSq < 1e-6) continue;
    for (const b of branches) {
      if (a === b) continue;
      const t = Math.max(0, Math.min(1, (b.x * a.x + b.y * a.y) / lenSq));
      const dist = Math.hypot(b.x - t * a.x, b.y - t * a.y);
      const need = b.r + 4.1;
      if (dist < need) {
        scale = Math.max(scale, need / Math.max(1e-3, dist));
      }
    }
  }
  for (const branch of branches) {
    branch.x *= scale;
    branch.y *= scale;
    const dx = branch.x - branch.parent.x;
    const dy = branch.y - branch.parent.y;
    for (const node of branch.members) {
      node.x += dx;
      node.y += dy;
    }
  }
}

// Test the moved fan against both the new bisector and the neighboring
// spoke. Offsets are relative to the original parent until the move commits.
function fanReach(a, x, y, bx, by) {
  const dx = bx - x, dy = by - y;
  const dist = Math.hypot(dx, dy);
  const len2 = bx * bx + by * by;
  let reach = 0;
  for (const n of a.members) {
    const u = n.x - a.x, v = n.y - a.y;
    const projection = (u * dx + v * dy) / dist;
    if (projection >= dist / 2) return Infinity;
    reach = Math.max(reach, projection + n.r);
    const t = Math.max(0, Math.min(1, ((x + u) * bx + (y + v) * by) / len2));
    if (Math.hypot(x + u - t * bx, y + v - t * by) < n.r + 6) return Infinity;
  }
  return reach;
}

function fansClear(a, x, y, b, crowded) {
  const distance = Math.hypot(x - b.x, y - b.y);
  if (!crowded && distance < a.r + b.r + SUB_GAP) return false;
  const left = fanReach(a, x, y, b.x, b.y), right = fanReach(b, b.x, b.y, x, y);
  return left + right + SUB_GAP <= distance;
}

// Balance the gap between neighboring trunks and their nearest tips.
// A single protruding leaf should not dictate the position of a whole fan.
function fanGap(a, b) {
  let gap = Infinity;
  for (const n of a.members) for (const m of b.members) {
    gap = Math.min(gap, Math.hypot(n.x - m.x, n.y - m.y) - n.r - m.r);
  }
  return 0.45 * gap + 0.55 * Math.hypot(a.x - b.x, a.y - b.y);
}

function rotatedFan(a, angle) {
  if (!angle) return a;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const rotate = n => ({x:n.x * cos - n.y * sin, y:n.y * cos + n.x * sin, r:n.r});
  return {...rotate(a), members:a.members.map(rotate)};
}

function settleProjectFans(branches, belt) {
  if (branches.length < 2) return;
  const demand = branches.reduce((sum, a) => sum + 2 * Math.asin(
    a.r / (belt.r + a.r + CROSS_BRANCH_PADDING)), 0);
  const crowded = demand > TAU;
  const gaps = branches.map((a, i) => fanGap(a, branches[(i + 1) % branches.length]));
  // Two adjacent fans drifting in lockstep leave the same hole behind.
  // Let the larger fan take the gap and keep the other on its side.
  const shifts = gaps.map((g, i) => g - gaps[(i + gaps.length - 1) % gaps.length]);
  const indices = new Map(branches.map((a, i) => [a, i]));
  const order = [...branches].sort((a, b) => b.r - a.r);
  for (const a of order) {
    const length = Math.hypot(a.x, a.y);
    if (!length) continue;
    const ux = a.x / length, uy = a.y / length;
    let inward = a.parent.r;
    for (const n of a.members) {
      inward = Math.max(inward, n.r - (n.x - a.x) * ux - (n.y - a.y) * uy);
    }
    // Retain some depth for larger branches instead of forming a uniform ring.
    const i = indices.get(a), prev = (i + branches.length - 1) % branches.length;
    const next = (i + 1) % branches.length;
    const prominence = a.r - (branches[prev].r + branches[next].r) / 2;
    const extra = crowded ? Math.min(17, Math.max(0, prominence * 1.4)) : 0;
    let minRadius = belt.r + inward + CROSS_BRANCH_PADDING + 0.3 * (a.r - inward) + extra;
    let delta = shifts[i];
    const neighbor = delta > 0 ? next : prev;
    if (crowded && Math.abs(delta) >= 4 && delta * shifts[neighbor] > 0 &&
        Math.abs(shifts[neighbor]) >= 0.6 * Math.abs(delta) && branches[neighbor].r > a.r) {
      minRadius = Math.min(length, minRadius + Math.min(16, Math.abs(delta)));
      delta = -0.5 * delta;
    }
    const separation = b => Math.abs(Math.atan2(a.x * b.y - a.y * b.x, a.x * b.x + a.y * b.y));
    const limit = Math.min(0.26, a.angularLimit, separation(branches[prev]) * 0.45, separation(branches[next]) * 0.45);
    const turn = Math.abs(delta) < 4 ? 0 : Math.max(-limit, Math.min(limit, 0.8 * delta / length));
    const margin = Math.min(0.11, limit);
    const angles = turn ? [turn, turn / 2, 0] : [0];
    if (crowded) angles.push(margin, -margin);
    const trials = angles.map(angle => rotatedFan(a, angle));
    // Try several radii and directions together. Only commit a rigid move
    // once the fan clears every neighbor and its incoming spoke.
    if (minRadius > length) continue;
    const steps = 8;
    // Give up one radial step before halving the preferred turn.
    search: for (let cost = 0; cost < steps + trials.length; cost++) {
      for (const [rank, trial] of trials.entries()) {
        const step = cost - rank;
        if (step < 0 || step > steps) continue;
        const r = minRadius + (length - minRadius) * step / steps;
        const x = r * trial.x / length, y = r * trial.y / length;
        if (!branches.every(b => a === b || fansClear(trial, x, y, b, crowded))) continue;
        const dx = x - trial.x, dy = y - trial.y;
        for (const [j, n] of a.members.entries()) {
          n.x = trial.members[j].x + dx;
          n.y = trial.members[j].y + dy;
        }
        a.x = x;
        a.y = y;
        break search;
      }
    }
  }
}

// Project descendants inherit the incoming ray. Inbox clusters keep their own orbit.
function growBranch(root, childrenOf, clusterId, angle) {
  const members = [root];
  const rays = [angle];
  root.clusterId = clusterId;
  const signed = key => 2 * hashUnit(key) - 1;
  for (let i = 0; i < members.length; i++) {
    const parent = members[i];
    const kids = childrenOf(parent);
    const count = kids.length;
    if (!count) continue;
    const first = parent === root;
    const aperture = first ? Math.min(3.10, 0.85 + count * 0.24) : Math.min(2.86, 0.75 + count * 0.22);
    const spread = aperture * (0.86 + 0.165 * hashUnit('sp:' + parent.id));
    const base = parent.r + (first ? 17 : 13) + Math.min(12, count);
    const widths = kids.map(k => 1 + 0.45 * Math.sqrt(k.weight - 1));
    const span = widths.reduce((a, b) => a + b, 0) - (widths[0] + widths[count - 1]) / 2;
    let cursor = -widths[0] / 2;
    for (const [j, child] of kids.entries()) {
      const u = count === 1 ? 0 : (cursor + widths[j] / 2) / span - 0.5;
      cursor += widths[j];
      const jitter = count === 1 ? 0.24 : 0.12 * spread / count;
      const ray = rays[i] + u * spread + jitter * signed('sub:' + child.id);
      const stagger = count > 6 ? (j % 2 ? 1.09 : 0.93) : 1;
      const dist = count <= 2 && child.weight === 1
        ? parent.r + child.r + 11 + 5 * hashUnit('length:' + child.id)
        : base * stagger * (1 + 0.165 * signed('dr:' + child.id));
      child.x = parent.x + dist * Math.cos(ray);
      child.y = parent.y + dist * Math.sin(ray);
      child.clusterId = clusterId;
      members.push(child);
      rays.push(ray);
    }
    staggerSiblings(parent, kids, false);
    for (const [j, child] of kids.entries()) {
      rays[rays.length - count + j] = Math.atan2(child.y - parent.y, child.x - parent.x);
    }
  }
  polishSeparation(members, (a, b) => a.r + b.r + 3.4, 24, root);
  return members;
}

// Keep leaves on their chosen radius. Rotate only an obstructing leaf, testing
// both its own spoke and the clearance of adjacent spokes before accepting.
function clearLeafRays(members, byId, anchor) {
  const links = [];
  const parents = new Set();
  for (const child of members) {
    const parent = byId.get(child.parentId);
    if (parent && child !== anchor) {
      links.push({parent, child});
      parents.add(parent);
    }
  }
  function blocks(a, b, q) {
    if (q === a || q === b) return false;
    const dx = b.x - a.x, dy = b.y - a.y;
    const x = q.x - a.x, y = q.y - a.y;
    const dot = x * dx + y * dy;
    const len2 = dx * dx + dy * dy;
    if (dot <= 0 || dot >= len2) return false;
    // Reserve room for curvature as well as the central disk.
    const pad = q.r + Math.min(5, 0.0425 * Math.sqrt(len2));
    return (x * dy - y * dx) ** 2 < pad * pad * len2;
  }
  for (const {parent,child} of links) {
    if (parents.has(child) || (child.weight > 1 && parent === anchor)) continue;
    const blocked = () => links.some(e => blocks(e.parent, e.child, child)) ||
      members.some(q => blocks(parent, child, q));
    if (!blocked()) continue;
    const x = child.x, y = child.y;
    const angle = Math.atan2(y - parent.y, x - parent.x);
    const r = Math.hypot(x - parent.x, y - parent.y);
    for (let i = 1; i <= 16; i++) {
      const theta = angle + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 0.055;
      child.x = parent.x + r * Math.cos(theta);
      child.y = parent.y + r * Math.sin(theta);
      if (!members.some(n => n !== child &&
          (n.x - child.x) ** 2 + (n.y - child.y) ** 2 < (n.r + child.r + 3.2) ** 2) &&
          !blocked()) break;
      child.x = x;
      child.y = y;
    }
  }
}

function makeProjectGalaxy(hub, childrenOf, angle) {
  const leaves = [];
  const parents = [];
  for (const node of childrenOf(hub)) {
    if (childrenOf(node).length) parents.push(node);
    else leaves.push(node);
  }
  hub.clusterId = hub.id;
  const innerMembers = [hub, ...leaves];
  const innerLinks = leaves.map((child, index) => {
    const phase = FIRST_ANGLE + TAU * (index + 0.45 * hashUnit('angle:' + child.id)) / leaves.length;
    child.clusterId = hub.id;
    const tier = hashUnit('tier:' + child.id);
    const gap = leaves.length > 8
      ? (tier < 0.34 ? 15 : tier < 0.70 ? 26 : 39) + 6 * hashUnit('lrad:' + child.id)
      : 14 + 10 * hashUnit('length:' + child.id);
    child.restLength = hub.r + child.r + gap;
    child.x = Math.cos(phase) * child.restLength;
    child.y = Math.sin(phase) * child.restLength;
    return { parent: hub, child };
  });
  staggerSiblings(hub, leaves, true);
  relaxLocal(innerMembers, innerLinks, hub);

  const weights = parents.map(p => 1.35 + 0.62 * Math.sqrt(p.weight));
  const unit = TAU / (weights.reduce((a, b) => a + b, 0) || 1);
  let cursor = FIRST_ANGLE - (weights[0] || 0) * unit / 2;
  const branches = parents.map((parent, index) => {
    const sector = weights[index] * unit;
    const angle = cursor + sector * (0.5 + 0.26 * (hashUnit('ang:' + parent.id) - 0.5));
    cursor += sector;
    const members = growBranch(parent, childrenOf, hub.id, angle);
    return {
      id: parent.id, parent, members, r: Math.max(parent.r + 6, memberRadius(members)),
      angle, angularLimit: 0.33 * sector, x: 0, y: 0, vx: 0, vy: 0
    };
  });
  const belt = { id: hub.id, r: memberRadius(innerMembers), x: 0, y: 0, vx: 0, vy: 0 };
  placeSubGalaxies(branches, belt);
  separateSubGalaxies(branches, belt);

  const members = innerMembers.concat(branches.flatMap((branch) => branch.members));
  // Rotate each subtree as a rigid unit after territory packing. A second
  // translation-only pass would change the incoming angle again.
  for (const branch of branches) {
    const { parent } = branch;
    const delta = Math.atan2(parent.y, parent.x) - branch.angle;
    const cos = Math.cos(delta), sin = Math.sin(delta);
    for (const child of branch.members) {
      const x = child.x - parent.x, y = child.y - parent.y;
      child.x = parent.x + x * cos - y * sin;
      child.y = parent.y + x * sin + y * cos;
    }
  }
  const byId = new Map(members.map(n => [n.id, n]));
  for (const branch of branches) clearLeafRays(branch.members, byId, branch.parent);
  settleProjectFans(branches, belt);
  clearLeafRays([...innerMembers, ...parents], byId, hub);
  for (const child of members) {
    if (child === hub || !child.parentId) continue;
    const parent = byId.get(child.parentId);
    if (parent) child.restLength = Math.hypot(child.x - parent.x, child.y - parent.y);
  }
  return {
    id: hub.id, hub, members, branches, weight: hub.weight, angle,
    r: memberRadius(members), x: 0, y: 0, vx: 0, vy: 0
  };
}

function breathingClearance(a, b) {
  return a.r + b.r + Math.max(28, Math.min(48, 22 + 0.12 * Math.min(a.r, b.r)));
}

function keepProjectOrder(body) {
  if (body.angularLimit === undefined) return;
  const { x, y, angle, angularLimit } = body;
  const offset = Math.atan2(y * Math.cos(angle) - x * Math.sin(angle), x * Math.cos(angle) + y * Math.sin(angle));
  if (Math.abs(offset) <= angularLimit) return;
  const radius = Math.max(1e-6, Math.hypot(x, y));
  const theta = angle + Math.sign(offset) * angularLimit;
  body.x = radius * Math.cos(theta);
  body.y = radius * Math.sin(theta);
}

function warpHorizontalAngle(angle, strength = 0.18) {
  return angle - strength * Math.sin(2 * angle);
}

function placeGalaxies(bodies, core) {
  if (bodies.length < 2) return;
  const angleShift = Math.PI - core.angle;
  for (const body of bodies) {
    body.angle = warpHorizontalAngle(body.angle + angleShift, 0.18);
  }
  const projects = bodies.filter((body) => body.hub);
  if (projects.length > 2) {
    // Let each project drift toward its neighbors without crossing their preferred angles.
    for (const [i, body] of projects.entries()) {
      const before = projects[i - 1]?.angle ?? projects.at(-1).angle - TAU;
      const after = projects[i + 1]?.angle ?? projects[0].angle + TAU;
      body.angularLimit = 0.48 * Math.min(body.angle - before, after - body.angle);
    }
  }
  const coreDistance = 0.50 * core.r;
  const coreX = coreDistance * Math.cos(core.angle);
  const coreY = coreDistance * Math.sin(core.angle);
  for (const body of bodies) {
    const radius = body === core ? coreDistance : breathingClearance(core, body);
    const scaleX = body === core ? 1 : 1.24;
    const scaleY = body === core ? 1 : 0.78;
    body.x = scaleX * radius * Math.cos(body.angle);
    body.y = scaleY * radius * Math.sin(body.angle);
  }

  for (let iteration = 0; iteration < 90; iteration++) {
    for (const body of bodies) {
      if (body === core) {
        body.vx -= 0.14 * (body.x - coreX);
        body.vy -= 0.22 * (body.y - coreY);
      } else {
        const gravity = 0.014 + 0.021 * core.r / (core.r + body.r) + (body.hub ? 0 : 0.008);
        body.vx -= gravity * 0.56 * body.x;
        body.vy -= gravity * 1.75 * body.y;
      }
      const ux = Math.cos(body.angle);
      const uy = Math.sin(body.angle);
      const torque = (body.x * uy - body.y * ux) * (body.hub ? 0.045 : 0.012);
      body.vx -= torque * uy;
      body.vy += torque * ux;
    }
    forEachPair(bodies, (a, b, distance, ux, uy) => {
      const compression = breathingClearance(a, b) - distance;
      if (compression > 0) pushPair(a, b, ux, uy, 0.24 * compression);
    });
    const cooling = 1 - iteration / 90;
    for (const body of bodies) {
      integrate(body, 0.47 + 0.28 * cooling, 1 + 17 * cooling);
      keepProjectOrder(body);
    }
  }
  polishSeparation(bodies, (a, b) => breathingClearance(a, b) + 0.1, 12, core, keepProjectOrder);
}

function diskBounds(nodes) {
  const first = nodes[0];
  let left = first;
  let right = first;
  let top = first;
  let bottom = first;
  for (const node of nodes) {
    if (node.x - node.r < left.x - left.r) left = node;
    if (node.x + node.r > right.x + right.r) right = node;
    if (node.y - node.r < top.y - top.r) top = node;
    if (node.y + node.r > bottom.y + bottom.r) bottom = node;
  }
  return { left, right, top, bottom };
}

function enclosingCircle(nodes) {
  const { left, right, top, bottom } = diskBounds(nodes);
  const diameter = (a, b) => Math.hypot(b.x - a.x, b.y - a.y) + a.r + b.r;
  const [first, second] = diameter(left, right) >= diameter(top, bottom) ? [left, right] : [top, bottom];
  let { x, y, r } = first;
  for (const node of [second, ...nodes]) {
    const distance = Math.hypot(node.x - x, node.y - y);
    if (distance + node.r <= r) continue;
    if (distance + r <= node.r) {
      ({ x, y, r } = node);
      continue;
    }
    const radius = (r + distance + node.r) / 2;
    const fraction = (radius - r) / distance;
    x += (node.x - x) * fraction;
    y += (node.y - y) * fraction;
    r = radius;
  }
  return { x, y };
}

function constellationCenter(nodes, projects) {
  const center = enclosingCircle(nodes);
  if (projects.length < 3) return center;

  function isClockwise({ x, y }) {
    const start = Math.atan2(projects[0].y - y, projects[0].x - x);
    let previous = 0;
    for (let i = 1; i < projects.length; i++) {
      const angle = Math.atan2(projects[i].y - y, projects[i].x - x);
      const offset = (angle - start + TAU) % TAU;
      if (offset <= previous + 1e-5) return false;
      previous = offset;
    }
    return true;
  }

  if (isClockwise(center)) return center;
  // Move the circle center toward the macro origin only as far as the project order requires.
  let fraction = 0;
  let limit = 1;
  for (let i = 0; i < 16; i++) {
    const mid = (fraction + limit) / 2;
    if (isClockwise({ x: center.x * mid, y: center.y * mid })) fraction = mid;
    else limit = mid;
  }
  return { x: center.x * fraction, y: center.y * fraction };
}

function includeBeltSweep(bounds, belt, members) {
  const k = belt.outerRy / belt.outerRx;
  const cx = Math.abs(belt.cx);
  const cy = Math.abs(belt.cy);
  for (const node of members) {
    const rx = Math.hypot(node.x - belt.cx, (node.y - belt.cy) / k);
    const ry = rx * k;
    bounds.minX = Math.min(bounds.minX, belt.cx - rx - node.r);
    bounds.maxX = Math.max(bounds.maxX, belt.cx + rx + node.r);
    bounds.minY = Math.min(bounds.minY, belt.cy - ry - node.r);
    bounds.maxY = Math.max(bounds.maxY, belt.cy + ry + node.r);

    // In the outward quadrant, the derivative of squared distance divided by
    // sin(angle) * cos(angle) is monotone, so the farthest point can be bisected.
    let lo = 0;
    let hi = Math.PI / 2;
    for (let step = 0; step < 40; step++) {
      const mid = (lo + hi) / 2;
      const sin = Math.sin(mid);
      const cos = Math.cos(mid);
      if ((cy * ry + (ry - rx) * (ry + rx) * sin) * cos > cx * rx * sin) lo = mid;
      else hi = mid;
    }
    const angle = (lo + hi) / 2;
    bounds.radius = Math.max(bounds.radius, Math.hypot(cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)) + node.r);
  }
}

function computeLayout(topology, filtered, { inboxMode = 'belt', projectPositions = null, anchorProject = null } = {}) {
  const { visibleNodeIds, bridgeNodeIds, matchedNodeIds, weights, visiblePrimaryEdges, visibleLateralEdges } = filtered;
  const nodes = Object.create(null);
  for (const id of [...visibleNodeIds].sort()) {
    const { path, kind, depth, isInbox, color, label, code, title, status, historical, project, virtual, updatedAtMs, createdAtMs } =
      topology.nodes[id];
    const weight = weights[id];
    const { adType, frontmatter: fm } = topology.nodes[id];
    const activity = lifecycle({ status, adType, reviewStatus: fm?.review_status,
      handoffPending: fm?.handoff_pending === true || fm?.handoff_pending === 'true' });
    nodes[id] = {
      activity: activity.current && kind === 'card' ? activity.group : null,
      reviewStatus: String(fm?.review_status || '').trim().toLowerCase(),
      adType: adType || '',
      parentId: topology.nodes[id].parentId || null,
      children: [...topology.nodes[id].children],
      id, path, x: 0, y: 0, r: computeNodeRadius({ kind, depth }, weight), weight, depth, kind,
      bridge: bridgeNodeIds.has(id), matched: matchedNodeIds.has(id), isInbox, color, label, code, title, status, historical,
      project, virtual, updatedAtMs, createdAtMs, clusterId: null, restLength: null, vx: 0, vy: 0
    };
  }

  // The topology emits edges breadth-first and filtering preserves their order.
  for (const { source, target } of visiblePrimaryEdges) {
    const child = nodes[target];
    child.r = Math.min(child.r, Math.max(2.2, nodes[source].r * 0.74));
  }

  const childrenOf = (node) => topology.nodes[node.id].children.map((id) => nodes[id]).filter(Boolean);
  const projectCount = topology.projects.length;
  const projectStep = TAU / Math.max(1, projectCount);
  const hubsByProject = new Map();
  for (const hub of Object.values(nodes)) {
    if (hub.kind !== 'project_hub') continue;
    if (!hubsByProject.has(hub.project)) hubsByProject.set(hub.project, []);
    hubsByProject.get(hub.project).push(hub);
  }
  const projectGalaxies = topology.projects.flatMap(({ name }, projectIndex) => {
    const stars = hubsByProject.get(name) || [];
    return stars.map((hub, index) => {
      const angle = FIRST_ANGLE + projectStep * (projectIndex + index / (2 * stars.length));
      return makeProjectGalaxy(hub, childrenOf, angle);
    });
  });
  const manualPositions = projectGalaxies.flatMap((body) => {
    const name = body.hub.project;
    const pos = projectPositions && Object.hasOwn(projectPositions, name) ? projectPositions[name] : null;
    return Number.isFinite(pos?.x) && Number.isFinite(pos?.y) ? [{ body, pos }] : [];
  });
  const hasManualProjects = manualPositions.length > 0;
  const bodies = [...projectGalaxies];

  // A cross-project ancestor can become a layout root when its hub is filtered out.
  const inbox = Object.values(nodes).filter((node) =>
    node.kind !== 'project_hub' && !nodes[topology.nodes[node.id].parentId]).sort((a, b) =>
    b.updatedAtMs - a.updatedAtMs || compareCodes(a.code, b.code) || a.id.localeCompare(b.id, 'en'));
  const clusterCount = inboxMode !== 'clusters' || !inbox.length ? 0 : inbox.length <= 18 ? 1 : inbox.length <= 55 ? 2 : 3;
  for (let i = 0; i < clusterCount; i++) {
    const roots = inbox.slice(Math.ceil(i * inbox.length / clusterCount), Math.ceil((i + 1) * inbox.length / clusterCount));
    const desiredAngle = FIRST_ANGLE + TAU * (i + 0.5) / clusterCount;
    const gapOffset = projectCount >= clusterCount ? 0.5 : (i + 1) / (clusterCount + 1);
    const angle = projectGalaxies.length
      ? FIRST_ANGLE + (Math.floor((desiredAngle - FIRST_ANGLE) / projectStep) + gapOffset) * projectStep
      : desiredAngle;
    bodies.push(makeInboxGalaxy(roots, childrenOf, '__inbox__/' + i, angle));
  }

  const placed = Object.values(nodes);
  const bounds = { minX: 0, maxX: 0, minY: 0, maxY: 0, cx: 0, cy: 0, radius: 0 };
  const dashboardPos = { x: 0, y: 0 };
  if (!placed.length) return { nodes, primaryEdges: [], lateralEdges: [], galaxies: [], subGalaxies: [], bounds, dashboardPos };

  const coreCandidates = projectGalaxies.length ? projectGalaxies : bodies;
  if (coreCandidates.length) {
    const core = coreCandidates.reduce((max, body) => body.r > max.r ? body : max);
    placeGalaxies(hasManualProjects ? projectGalaxies : bodies, core);
  }
  if (hasManualProjects) {
    for (const body of bodies) {
      polishSeparation(body.members, (a, b) => a.r + b.r + 0.25, 12, body.hub);
      body.r = memberRadius(body.members);
    }
    for (const { body, pos } of manualPositions) {
      body.x = pos.x;
      body.y = pos.y;
    }
    const anchor = projectGalaxies.find((body) => body.hub.project === anchorProject);
    const clearance = (a, b) => breathingClearance(a, b) + 0.1;
    polishSeparation(projectGalaxies, clearance, 64, anchor, null, {
      tolerance: 1e-8, finish: finishManualSeparation
    });
    if (bodies.length > projectGalaxies.length) finishManualSeparation(bodies, clearance);
  }
  for (const body of bodies) {
    for (const node of body.members) {
      node.x += body.x;
      node.y += body.y;
    }
  }
  if (inbox.length && inboxMode !== 'clusters') {
    if (!hasManualProjects) {
      const projectNodes = projectGalaxies.flatMap((project) => project.members);
      polishSeparation(projectNodes, (a, b) => a.r + b.r + 0.25, 12);
    }
    const field = projectGalaxies.length
      ? makeInboxBelt(inbox, childrenOf, projectGalaxies, hasManualProjects)
      : makeInboxCloud(inbox, childrenOf);
    for (const node of field.members) {
      node.x += field.x;
      node.y += field.y;
    }
    bodies.push(field);
  } else if (!hasManualProjects) {
    polishSeparation(placed, (a, b) => a.r + b.r + 0.25, 12);
  }

  const center = hasManualProjects ? { x: 0, y: 0 } : constellationCenter(placed, projectGalaxies);
  for (const node of placed) {
    delete node.vx;
    delete node.vy;
    node.x -= center.x;
    node.y -= center.y;
    bounds.radius = Math.max(bounds.radius, Math.hypot(node.x, node.y) + node.r);
  }
  const { left, right, top, bottom } = diskBounds(placed);
  Object.assign(bounds, {
    minX: left.x - left.r, maxX: right.x + right.r, minY: top.y - top.r, maxY: bottom.y + bottom.r
  });

  const galaxies = bodies.map(({ id, kind, hub, members, weight, x, y, innerRx, innerRy, outerRx, outerRy }) => {
    const cx = x - center.x;
    const cy = y - center.y;
    const radius = memberRadius(members, cx, cy);
    if (kind === 'inbox_belt') {
      return { id, kind, project: '', color: INBOX_COLOR, cx, cy, radius, innerRx, innerRy, outerRx, outerRy, weight, hubId: null };
    }
    return {
      id, kind: hub ? 'project' : 'inbox', project: hub?.project ?? '', color: hub?.color ?? INBOX_COLOR,
      cx, cy, radius, weight, hubId: hub?.id ?? null
    };
  });
  const belt = hasManualProjects && galaxies.find(({ kind }) => kind === 'inbox_belt');
  if (belt) includeBeltSweep(bounds, belt, bodies.at(-1).members);
  const subGalaxies = projectGalaxies.flatMap(({ hub, branches }) => branches
    .filter(({ parent }) => parent.kind === 'card' && parent.depth === 1 && parent.weight >= 3)
    .map(({ parent, members }) => ({
      id: parent.id, hubId: hub.id, project: parent.project, color: parent.color,
      cx: parent.x, cy: parent.y, radius: Math.max(parent.r + 6, memberRadius(members, parent.x, parent.y)),
      weight: parent.weight
    })));
  const primaryEdges = visiblePrimaryEdges.map(({ source, target }) => ({
    source, target, width: computeEdgeWidth(nodes[source].weight, nodes[target].weight, nodes[source].r, nodes[target].r),
    bridge: nodes[source].bridge || nodes[target].bridge,
    clusterId: nodes[target].clusterId, restLength: nodes[target].restLength
  }));
  return { nodes, primaryEdges, lateralEdges: visibleLateralEdges, galaxies, subGalaxies, bounds, dashboardPos };
}

function resolveGraphNode(topology, value) {
  const key = norm(value);
  if (!key) return undefined;
  return topology.nodes[key] || Object.values(topology.nodes).find((node) =>
    node.path === key || node.code.toLowerCase() === key.toLowerCase());
}

function formatLocalLabel(node) {
  if (node.kind !== 'card') return clipLabel(node.title, 16);
  let title = cardTitle(node.title, node.code).trim();
  const prefixes = [node.code, node.project, node.code.replace(/^[a-z]+-/i, '')];
  for (const prefix of prefixes) {
    title = stripLabelPrefix(title, prefix);
    // A Chinese title can start directly after the project name.
    if (prefix && title.toLowerCase().startsWith(prefix.toLowerCase()) &&
        /^\p{Script=Han}/u.test(title.slice(prefix.length))) {
      title = title.slice(prefix.length);
    }
  }
  const runTitle = /^\d{4,8}[_-][^：:]+[：:]\s*(.+)$/u.exec(title);
  if (runTitle) title = runTitle[1];
  return [node.code, clipLabel(title, 6)].filter(Boolean).join(' ');
}

const LOCAL_CONTEXT_ALPHA = 0.18;
const LOCAL_MIN_ZOOM = 0.005;
const LOCAL_MAX_ZOOM = 1.45;
const LOCAL_FOCUS_MAX_ZOOM = 2.2;
const LOCAL_FRAME_PADDING = 16;

function localTaskRank(node) {
  if (node.status === 'closed') return 2;
  if (node.status === 'completed') return node.frontmatter?.review_status === 'pending' ? 0 : 2;
  return ['in_progress', 'running', 'async', 'needs_human', 'review', 'needs_input'].includes(node.status) ? 0 : 1;
}

function buildLocalScene(topology, projectPositions = null) {
  return computeLayout(topology, applyTimeFilter(topology), { projectPositions });
}

function localTaskContext(topology, focus, scene) {
  const cards = (ids) => ids.map((id) => topology.nodes[id]).filter((node) => node.kind === 'card');
  const children = cards(focus.children);
  const ancestors = [];
  for (let node = topology.nodes[focus.parentId]; node; node = topology.nodes[node.parentId]) {
    ancestors.push(node.id);
  }
  const parent = topology.nodes[focus.parentId];
  const hubId = topology.projects.find(({ name }) => name === focus.project)?.hubId;
  const members = !children.length && parent ? cards(parent.children).filter((node) => node !== focus) : children;
  const neighbors = scene.lateralEdges.flatMap(({ source, target }) =>
    source === focus.id ? [target] : target === focus.id ? [source] : []);

  const core = [focus.id, ...members.map(({ id }) => id)];
  if (!children.length && parent) core.push(parent.id);
  const spotlight = new Set([...core, ...ancestors, hubId, ...neighbors].filter((id) => id && scene.nodes[id]));
  // Far cross-project links keep their world coordinates without pulling the telescope away from its subject.
  const frame = new Set(core.filter((id) => scene.nodes[id]?.project === focus.project));
  const center = scene.nodes[focus.id];
  const reach = Math.max(55, ...[...frame].map((id) =>
    Math.hypot(scene.nodes[id].x - center.x, scene.nodes[id].y - center.y)));
  for (const id of [parent?.id, hubId, ...neighbors]) {
    const star = scene.nodes[id];
    if (star?.project === focus.project && Math.hypot(star.x - center.x, star.y - center.y) <= reach * 1.18) frame.add(id);
  }
  return {
    spotlight, frame, parentId: parent?.id, hubId,
    related: [...ancestors.filter((id) => topology.nodes[id].kind === 'card'), ...members.map(({ id }) => id), ...neighbors]
  };
}

function localNoteReferences(topology, focus, resolvedLinks) {
  const byPath = new Map(Object.values(topology.nodes).map((node) => [node.path, node.id]));
  const neighbors = new Set();
  const edges = [];
  const add = (path, outgoing) => {
    const id = byPath.get(path);
    if (!id || id === focus.id || neighbors.has(id)) return;
    neighbors.add(id);
    edges.push({ source: outgoing ? focus.id : id, target: outgoing ? id : focus.id, relation: 'reference' });
  };
  for (const path of Object.keys(resolvedLinks[focus.path] || {})) add(path, true);
  for (const [path, links] of Object.entries(resolvedLinks)) {
    if (Object.hasOwn(links || {}, focus.path)) add(path, false);
  }
  return { neighbors, edges };
}

function localRows(topology, related, sizes) {
  return [...new Set(related)].map((id) => topology.nodes[id]).filter(Boolean)
    .sort((a, b) => localTaskRank(a) - localTaskRank(b) || compareCodes(a.code, b.code) || a.title.localeCompare(b.title))
    .map((node) => ({
      id: node.id, code: node.code, title: node.title, taskId: node.frontmatter?.task_id || node.dbTaskId || '',
      rank: localTaskRank(node), size: sizes.get(node.id)
    }));
}

function localDiskBounds(nodes) {
  if (!nodes.length) return null;
  const { left, right, top, bottom } = diskBounds(nodes);
  return { minX: left.x - left.r, maxX: right.x + right.r, minY: top.y - top.r, maxY: bottom.y + bottom.r };
}

function fitLocalCamera(layout, width, height) {
  const bounds = layout?.frameBounds;
  if (!bounds) return { x: 0, y: 0, zoom: 1 };
  const { minX, maxX, minY, maxY } = bounds;
  const subject = layout.nodes[layout.focusId];
  const anchored = layout.kind === 'lineage';
  const center = (low, high, position) => {
    const midpoint = (low + high) / 2;
    return anchored ? midpoint + (position - midpoint) * 0.2 : midpoint;
  };
  const x = center(minX, maxX, subject?.x);
  const y = center(minY, maxY, subject?.y);
  const inset = LOCAL_FRAME_PADDING + (layout.kind === 'activity' ? 9 : 12);
  const horizontal = Math.max(1, width - inset * 2);
  const vertical = Math.max(1, height - inset * 2 - (layout.kind === 'activity' ? 0 : 28));
  const zoom = Math.max(LOCAL_MIN_ZOOM, Math.min(anchored || layout.kind === 'project' ? LOCAL_FOCUS_MAX_ZOOM : LOCAL_MAX_ZOOM,
    horizontal / Math.max(30, (maxX - minX) * (anchored ? 1.2 : 1)),
    vertical / Math.max(30, (maxY - minY) * (anchored ? 1.2 : 1))));
  return { x, y: y + (layout.kind === 'activity' ? 0 : 10 / zoom), zoom };
}

function computeLocalLayout(topology, focusId, { scene, projectPositions = null, resolvedLinks = {}, note = null } = {}) {
  const path = norm(note?.path || focusId);
  const dashboard = path === '工作台.md' || path === 'Dashboard.md';
  const focus = dashboard ? null : resolveGraphNode(topology, focusId) || (/\.md$/i.test(path) ? {
    id: path, path, kind: 'other', code: '', title: basename(path), project: '', status: ''
  } : null);
  const kind = dashboard ? 'activity' : !focus ? 'empty' :
    focus.kind === 'project_hub' ? 'project' : focus.kind === 'card' ? 'lineage' : 'note';
  scene ||= buildLocalScene(topology, projectPositions);
  if (kind === 'project' && !scene.nodes[focus.id]) {
    // The all-vault view has no galaxy for an empty Hub. Use the global view's explicit-Hub path.
    const filter = applyTimeFilter(topology, { projects: [focus.project], includeHubId: focus.id });
    scene = computeLayout(topology, filter, { projectPositions });
  }

  const context = kind === 'lineage' ? localTaskContext(topology, focus, scene) : null;
  const references = kind === 'note' ? localNoteReferences(topology, focus, resolvedLinks) : null;
  const nodes = Object.create(null);
  const add = (star, original) => {
    const id = original.id;
    nodes[id] = {
      ...star, spotlight: !context || context.spotlight.has(id),
      rank: localTaskRank(original),
      branch: star.kind === 'project_hub' || original.children?.some((child) => topology.nodes[child].kind === 'card'),
      label: dashboard ? (star.kind === 'project_hub' ? star.project : '') : formatLocalLabel(star),
      taskId: original.frontmatter?.task_id || original.dbTaskId || ''
    };
  };
  for (const star of Object.values(scene.nodes)) {
    if (dashboard ? star.project : context ? star.project === focus.project || context.spotlight.has(star.id) :
      kind === 'project' ? star.project === focus.project :
      references && (star.id === focus.id || references.neighbors.has(star.id))) {
      add(star, topology.nodes[star.id]);
    }
  }
  if (references && !nodes[focus.id]) {
    const bounds = localDiskBounds(Object.values(nodes));
    add({ ...focus, x: bounds ? (bounds.minX + bounds.maxX) / 2 : 0, y: bounds ? (bounds.minY + bounds.maxY) / 2 : 0,
      r: 4, color: topology.colors.inbox }, focus);
  }
  const visible = ({ source, target }) => nodes[source] && nodes[target];
  const primaryEdges = kind === 'note' ? [] : scene.primaryEdges.filter(visible);
  const lateralEdges = context || kind === 'project' ? scene.lateralEdges.filter(visible) : [];
  const referenceEdges = references ? references.edges.filter(visible) : [];
  const relatedSizes = new Map();
  if (kind === 'project') {
    for (const { source, target } of primaryEdges) {
      if (source === focus.id && nodes[target].kind === 'card') relatedSizes.set(target, nodes[target].weight);
    }
  }
  const related = context?.related || (references ? [...references.neighbors] : [...relatedSizes.keys()]);
  const frame = context ? [...context.frame].map((id) => nodes[id]).filter(Boolean) : Object.values(nodes);
  const anchors = [];
  const fallback = [];
  if (!dashboard && focus && nodes[focus.id]) {
    anchors.push(focus.id, context?.parentId, context?.hubId);
    const distance = ({ x, y }) => Math.hypot(x - nodes[focus.id].x, y - nodes[focus.id].y);
    const near = context ? [...context.spotlight].map((id) => nodes[id]).filter(Boolean) : frame.slice();
    near.sort((a, b) => distance(a) - distance(b));
    anchors.push(...near.filter((node) => node.rank === 0 || kind === 'note').map(({ id }) => id));
    fallback.push(...near.map(({ id }) => id));
  }
  return {
    kind, nodes, focusId: focus?.id || null, project: focus?.project || '',
    primaryEdges, lateralEdges, referenceEdges, rows: localRows(topology, related, relatedSizes),
    galaxies: scene.galaxies.filter((g) => kind !== 'note' && nodes[g.hubId] && (dashboard || g.project === focus?.project)),
    subGalaxies: scene.subGalaxies.filter((g) => kind !== 'note' && nodes[g.id] && (dashboard || g.project === focus?.project)),
    frameBounds: localDiskBounds(frame), anchorIds: [...new Set(anchors.filter((id) => nodes[id]))].slice(0, 5), fallbackIds: fallback
  };
}

function stepLivePhysics(liveNodes, primaryEdges, options = {}) {
  const { pinnedId = null, pinnedX = 0, pinnedY = 0, damping = 0.80, springK = 0.14, homeK = null } = options;
  const nodes = Object.values(liveNodes);
  const pinned = lookup(liveNodes, pinnedId);
  if (pinned) Object.assign(pinned, { x: pinnedX, y: pinnedY, vx: 0, vy: 0 });
  const homeStrength = homeK ?? (pinnedId ? 0.032 : 0.065);
  for (const node of nodes) {
    if (node === pinned) continue;
    node.vx += (node.homeX - node.x) * homeStrength;
    node.vy += (node.homeY - node.y) * homeStrength;
  }
  for (const edge of primaryEdges) {
    const parent = lookup(liveNodes, edge.source);
    const child = lookup(liveNodes, edge.target);
    if (parent && child) pullEdge(parent, child, edge.restLength || 36, springK);
  }
  forEachPair(nodes, (a, b, distance, ux, uy) => {
    const contact = a.r + b.r;
    const overlap = contact + 12 - distance;
    if (overlap > 0) {
      const force = 0.075 * overlap + 0.30 * Math.max(0, contact - distance);
      pushPair(a, b, ux, uy, force);
    }
  });

  let energy = 0;
  for (const node of nodes) {
    if (node === pinned) {
      node.vx = 0;
      node.vy = 0;
    } else {
      integrate(node, damping, 28);
      energy += node.vx ** 2 + node.vy ** 2;
    }
  }
  // Hard non-overlap projection so dragged/pinned disks immediately part dense neighbor chains without overlapping.
  for (let pass = 0; pass < 64; pass++) {
    let pushed = false;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        const minDist = a.r + b.r + 0.5;
        if (dist >= minDist) continue;
        pushed = true;
        let ux, uy;
        if (dist > 1e-6) {
          ux = dx / dist;
          uy = dy / dist;
        } else {
          const angle = hashUnit(a.id + '|' + b.id) * TAU;
          ux = Math.cos(angle);
          uy = Math.sin(angle);
          dist = 0;
        }
        const need = minDist - dist;
        if (a === pinned && b !== pinned) {
          b.x += ux * need;
          b.y += uy * need;
        } else if (b === pinned && a !== pinned) {
          a.x -= ux * need;
          a.y -= uy * need;
        } else if (a !== pinned && b !== pinned) {
          a.x -= ux * (need * 0.5);
          a.y -= uy * (need * 0.5);
          b.x += ux * (need * 0.5);
          b.y += uy * (need * 0.5);
        }
      }
    }
    if (!pushed) break;
  }
  return { liveNodes, energy, settled: energy < 0.02 };
}

function interpolateLayouts(prevLayout, nextLayout, t) {
  const eased = 1 - (1 - Math.max(0, Math.min(1, t))) ** 3;
  const prevNodes = prevLayout?.nodes || {};
  const nextNodes = nextLayout.nodes;
  const prevParents = new Map((prevLayout?.primaryEdges || []).map(({ source, target }) => [target, source]));
  const nextParents = new Map((nextLayout.primaryEdges || []).map(({ source, target }) => [target, source]));
  const frames = Object.create(null);
  const mix = (start, end) => start * (1 - eased) + end * eased;
  for (const id of new Set([...Object.keys(prevNodes), ...Object.keys(nextNodes)])) {
    const prev = lookup(prevNodes, id);
    const next = lookup(nextNodes, id);
    const start = prev || lookup(prevNodes, nextParents.get(id)) || prevLayout?.dashboardPos ||
      lookup(nextNodes, nextParents.get(id)) || nextLayout.dashboardPos || next;
    const end = next || lookup(nextNodes, prevParents.get(id)) || nextLayout.dashboardPos || prev;
    const startAlpha = prev ? (Number.isFinite(prev.alpha) ? prev.alpha : 1) : 0;
    const endAlpha = next ? (Number.isFinite(next.alpha) ? next.alpha : 1) : 0;
    frames[id] = {
      x: mix(start.x, end.x), y: mix(start.y, end.y),
      r: mix(prev?.r ?? 0, next?.r ?? 0), alpha: mix(startAlpha, endAlpha)
    };
  }
  return frames;
}

module.exports = {
  PROJECT_GALAXY_PALETTE, DASHBOARD_COLOR, INBOX_COLOR, INBOX_FILTER_KEY,
  parseTimestampMs, extractCodeFromPath, historyKind, historyOptions, hiddenByHistory, graphSearch, isExcludedGraphFile, classifyNode, formatShortLabel, compareCodes,
  resolveProjectColorMap, buildGraphTopology, computeNodeRadius, computeEdgeWidth, applyTimeFilter, computeLayout,
  resolveGraphNode, buildLocalScene, computeLocalLayout, fitLocalCamera, formatLocalLabel,
  LOCAL_CONTEXT_ALPHA, LOCAL_MIN_ZOOM, LOCAL_FRAME_PADDING, interpolateLayouts, rotateBeltPosition, stepLivePhysics
};
