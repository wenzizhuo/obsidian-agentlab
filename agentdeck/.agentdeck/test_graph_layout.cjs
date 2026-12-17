'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PROJECT_GALAXY_PALETTE, DASHBOARD_COLOR, INBOX_COLOR, INBOX_FILTER_KEY,
  parseTimestampMs, extractCodeFromPath, isExcludedGraphFile, classifyNode, formatShortLabel, compareCodes,
  resolveProjectColorMap, buildGraphTopology, computeNodeRadius, computeEdgeWidth, applyTimeFilter, computeLayout,
  buildLocalScene, computeLocalLayout, fitLocalCamera, LOCAL_CONTEXT_ALPHA, LOCAL_MIN_ZOOM,
  interpolateLayouts, rotateBeltPosition, stepLivePhysics
} = require('../.obsidian/plugins/deck-office/graph-layout.js');
const { createGraphViewClass } = require('../.obsidian/plugins/deck-office/graph-view.js');
const { layoutLocalLabels, localScreenRadius, localEdgeVisible, createLocalGraphViewClass } = require('../.obsidian/plugins/deck-office/local-graph-view.js');

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 10, 12);
const TAU = Math.PI * 2;

function note(path, frontmatter = {}, metadata = {}) {
  return {
    id: path.replace(/\\/g, '/'), path, basename: path.split(/[\\/]/).pop().replace(/\.md$/, ''),
    mtime: 0, ctime: 0, frontmatter, ...metadata
  };
}

function approximately(actual, expected, tolerance = 1e-8) {
  assert.ok(Math.abs(actual - expected) <= tolerance, actual + ' is not close to ' + expected);
}

function angleBetween(origin, node) {
  return Math.atan2(node.y - origin.y, node.x - origin.x);
}

function clockwise(angle, start) {
  return ((angle - start) % TAU + TAU) % TAU;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function layoutAspect({ bounds }) {
  return (bounds.maxX - bounds.minX) / (bounds.maxY - bounds.minY);
}

function assertRecencyGradient(roots, center) {
  const ordered = [...roots].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const count = Math.max(1, Math.floor(ordered.length / 4));
  const average = (nodes) => nodes.reduce((sum, node) => sum + distance(center, node), 0) / nodes.length;
  assert.ok(average(ordered.slice(0, count)) < average(ordered.slice(-count)), 'Newer roots should average closer to center');
}

function assertBeltOrbit(layout, samples = 12) {
  const belt = layout.galaxies.find(({ kind }) => kind === 'inbox_belt');
  const projects = layout.galaxies.filter(({ kind }) => kind === 'project');
  const members = Object.values(layout.nodes).filter(({ clusterId }) => clusterId === belt.id);
  const k = belt.outerRy / belt.outerRx;
  const ellipticalRadius = (x, y) => Math.hypot(x - belt.cx, (y - belt.cy) / k);
  const fitted = labelView();
  fitted.current = layout;
  fitted.fitToBounds(layout.bounds, false);
  approximately(belt.innerRy, belt.innerRx * k);
  for (const project of projects) {
    for (let i = 0; i < 128; i++) {
      const angle = i * TAU / 128;
      const radius = project.radius + 26;
      const x = project.cx + radius * Math.cos(angle);
      const y = project.cy + radius * Math.sin(angle);
      assert.ok(ellipticalRadius(x, y) < belt.innerRx, project.id + ' crosses the inner rim');
    }
  }
  for (let i = 0; i <= samples; i++) {
    const angle = i * TAU / samples;
    const orbit = members.map((node) => {
      const pos = rotateBeltPosition(node.x, node.y, belt, angle);
      approximately(ellipticalRadius(pos.x, pos.y), ellipticalRadius(node.x, node.y));
      return { ...node, ...pos };
    });
    for (const [index, node] of orbit.entries()) {
      assert.ok((Math.abs(node.x - fitted.camera.x) + node.r) * fitted.camera.zoom < fitted.width / 2);
      assert.ok((Math.abs(node.y - fitted.camera.y) + node.r) * fitted.camera.zoom < fitted.height / 2);
      for (const project of projects) {
        const clearance = Math.hypot(node.x - project.cx, node.y - project.cy) - project.radius - node.r;
        assert.ok(clearance >= 26, node.id + ' approaches ' + project.id + ' at angle ' + angle);
      }
      for (const other of orbit.slice(index + 1)) {
        assert.ok(distance(node, other) >= node.r + other.r, node.id + ' overlaps ' + other.id + ' at angle ' + angle);
      }
    }
  }
}

function assertGeometry(layout) {
  const nodes = Object.values(layout.nodes);
  const { bounds } = layout;
  assert.equal(bounds.cx, 0);
  assert.equal(bounds.cy, 0);
  if (!nodes.length) {
    assert.deepEqual(bounds, { minX: 0, maxX: 0, minY: 0, maxY: 0, cx: 0, cy: 0, radius: 0 });
    return;
  }
  approximately(bounds.minX, Math.min(...nodes.map((node) => node.x - node.r)));
  approximately(bounds.maxX, Math.max(...nodes.map((node) => node.x + node.r)));
  approximately(bounds.minY, Math.min(...nodes.map((node) => node.y - node.r)));
  approximately(bounds.maxY, Math.max(...nodes.map((node) => node.y + node.r)));
  approximately(bounds.radius, Math.max(...nodes.map((node) => Math.hypot(node.x, node.y) + node.r)));
  for (const [i, a] of nodes.entries()) {
    assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y));
    for (const b of nodes.slice(i + 1)) {
      assert.ok(distance(a, b) >= a.r + b.r, a.id + ' overlaps ' + b.id);
    }
  }
}

function assertGalaxies(layout, { ordered = true, padding = 0 } = {}) {
  const { galaxies, nodes } = layout;
  assert.equal(galaxies.reduce((sum, galaxy) => sum + galaxy.weight, 0), Object.keys(nodes).length);
  const centers = galaxies.map((galaxy) => ({ ...galaxy, x: galaxy.cx, y: galaxy.cy }));
  const projects = centers.filter(({ kind }) => kind === 'project');
  for (const [i, galaxy] of centers.entries()) {
    const members = Object.values(nodes).filter((node) => node.clusterId === galaxy.id);
    assert.equal(galaxy.weight, members.length);
    approximately(galaxy.radius, Math.max(...members.map((node) => distance(galaxy, node) + node.r)));
    if (galaxy.kind === 'project') {
      const hub = nodes[galaxy.hubId];
      assert.equal(galaxy.color, hub.color);
      assert.equal(galaxy.project, hub.project);
      approximately(distance(galaxy, hub), 0);
    } else {
      assert.equal(galaxy.hubId, null);
      assert.equal(galaxy.color, INBOX_COLOR);
    }
    if (galaxy.kind === 'inbox_belt') {
      assert.equal(galaxy.id, '__inbox_belt__');
      assert.equal(galaxy.project, '');
      for (const node of members) {
        for (const project of projects) {
          const clearance = distance(node, project) - project.radius - node.r;
          assert.ok(clearance >= 24, node.id + ' intrudes on ' + project.id);
        }
      }
      const roots = members.filter((node) => node.isInbox);
      if (roots.length >= 8) assertRecencyGradient(roots, galaxy);
      continue;
    }
    for (const neighbor of centers.slice(i + 1)) {
      if (neighbor.kind === 'inbox_belt') continue;
      const expected = Math.max(28, Math.min(48, 22 + 0.12 * Math.min(galaxy.radius, neighbor.radius)));
      const gap = distance(galaxy, neighbor) - galaxy.radius - neighbor.radius;
      assert.ok(gap >= expected + padding - 1e-8, galaxy.id + ' clearance to ' + neighbor.id + ' is ' + gap);
    }
  }
  for (const edge of layout.primaryEdges) {
    assert.equal(edge.clusterId, nodes[edge.source].clusterId);
    assert.equal(edge.clusterId, nodes[edge.target].clusterId);
    assert.equal(edge.restLength, nodes[edge.target].restLength);
  }
  if (ordered && projects.length > 2) {
    const origin = { x: 0, y: 0 };
    const start = angleBetween(origin, projects[0]);
    const order = projects.slice().sort((a, b) =>
      clockwise(angleBetween(origin, a), start) - clockwise(angleBetween(origin, b), start));
    assert.deepEqual(order.map(({ id }) => id), projects.map(({ id }) => id));
  }
}

test('timestamps handle numeric, Date, local calendar, zoned strings, and fallbacks', () => {
  assert.equal(parseTimestampMs(0, 99), 0);
  assert.equal(parseTimestampMs(-42), -42);
  assert.equal(parseTimestampMs(new Date(NOW)), NOW);
  assert.equal(parseTimestampMs('2026-12-01'), new Date(2026, 11, 1).getTime());
  assert.equal(parseTimestampMs('2026-12-01 17:02'), new Date(2026, 11, 1, 17, 2).getTime());
  assert.equal(parseTimestampMs('2026-12-01T17:02:45'), new Date(2026, 11, 1, 17, 2, 45).getTime());
  assert.equal(parseTimestampMs('2026-12-01T17:02:45.204Z'), Date.UTC(2026, 11, 1, 17, 2, 45, 204));
  assert.equal(parseTimestampMs('2026-12-01T17:02:45+08:00'), Date.UTC(2026, 11, 1, 9, 2, 45));
  for (const invalid of [undefined, null, '', 'invalid', Infinity, NaN, new Date(NaN), {}]) {
    assert.equal(parseTimestampMs(invalid, 123), 123);
  }

  const item = note('Inbox/ad-ts.1_Time.md', { updated_at: 'bad' }, { mtime: 20, ctime: 10 });
  const fallback = note('Inbox/ad-ts.2_Fallback.md', {}, { mtime: 0, ctime: 10 });
  const { nodes } = buildGraphTopology([item, fallback]);
  assert.equal(nodes[item.id].updatedAtMs, 20);
  assert.equal(nodes[item.id].createdAtMs, 10);
  assert.equal(nodes[fallback.id].updatedAtMs, 10);
  assert.equal(nodes[fallback.id].createdAtMs, 10);
});

test('file exclusions, code extraction, and kind classification use normalized paths', () => {
  const excluded = [
    '.obsidian\\plugins\\Readme.md', '.agentdeck\\Notes.md', 'Projects/A/AGENTS.md', 'CLAUDE.md',
    'docs/demo-vault/zh/项目/A/Example.md', 'docs/en/03-advanced.md',
    '任务索引.base', 'Tasks.base', 'Projects/A/photo.png'
  ];
  for (const path of excluded) assert.ok(isExcludedGraphFile(path), path);
  assert.ok(!isExcludedGraphFile('docs/en/Research.md'));
  assert.ok(!isExcludedGraphFile('Projects/A/README.md'));
  assert.ok(isExcludedGraphFile('Note.md', { status: ' CaNcElLeD ' }));
  assert.ok(!isExcludedGraphFile('Projects\\A\\AD-A.1_Title.md', { status: 'blocked' }));
  assert.equal(extractCodeFromPath('Projects\\A\\AD-A.1_Title.md'), 'ad-a.1');
  assert.equal(extractCodeFromPath('Inbox/ad-a.1.md'), '');
  assert.equal(classifyNode(note('工作台.md')), 'dashboard');
  assert.equal(classifyNode(note('Dashboard.md')), 'dashboard');
  assert.equal(classifyNode(note('项目\\甲\\甲.md')), 'project_hub');
  assert.equal(classifyNode(note('Notes/Hub.md', { ad_type: 'project_hub' })), 'project_hub');
  assert.equal(classifyNode(note('Inbox/External.md', { task_id: 'opaque-id' })), 'card');
  assert.equal(classifyNode(note('Note.md')), 'other');
  const topology = buildGraphTopology([...excluded.map((path) => note(path)),
    note('Dashboard.md'), note('工作台.md'), note('Cancelled.md', { status: 'cancelled' })]);
  assert.deepEqual(Object.keys(topology.nodes), []);
  assert.equal(topology.dashboardId, null);
  const layout = computeLayout(topology, applyTimeFilter(topology));
  assert.deepEqual(layout.galaxies, []);
  assertGeometry(layout);
});

test('topology picks explicit, SQLite, code prefix, and hub parents in priority order', () => {
  const hub = note('Projects/Alpha/Alpha.md');
  const root = note('Projects/Alpha/ad-aa.1_Root.md', { task_id: 'root-task' });
  const levelTwo = note('Projects/Alpha/ad-aa.1.3_Middle.md', { aliases: 'Ancestor Alias' });
  const deep = note('Projects/Alpha/ad-aa.1.3.1.2_Deep.md');
  const otherRoot = note('Projects/Alpha/ad-aa.2_Another.md');
  const explicit = note('Projects/Alpha/ad-aa.1.5_Explicit.md', { parent: '[[Ancestor Alias#Scope|shown]]' },
    { dbParentId: 'sqlite-other' });
  const sqlite = note('Projects/Alpha/ad-aa.1.6_Sqlite.md', { parent: 'missing' });
  const sqliteItem = note('Projects/Alpha/ad-aa.1.7_SqliteItem.md', {}, { dbParentId: 'sqlite-other' });
  const inboxChild = note('其他任务/ad-in.2_Alpha：in.2 — Adopted.md', { parent: 'root-task' });
  const inboxRoot = note('Inbox/ad-in.3_Independent.md');
  const virtualHubChild = note('Inbox/ad-z.1_Virtual.md', { project: 'Zulu' });
  const topology = buildGraphTopology([hub, root, levelTwo, deep, otherRoot, explicit, sqlite, sqliteItem,
    inboxChild, inboxRoot, virtualHubChild], {
    lang: 'zh',
    dbTasksByPath: { [sqlite.id]: { id: 'sqlite-child', parent_id: 'sqlite-other' } },
    dbTasksById: new Map([['sqlite-other', { mirrorPath: otherRoot.path }]])
  });
  const { nodes, nodeMap, dashboardId, primaryEdges } = topology;
  assert.equal(dashboardId, null);
  assert.equal(nodes.__dashboard__, undefined);
  assert.deepEqual(topology.projects.map(({ name }) => name), ['Alpha', 'Zulu']);
  assert.equal(nodes[virtualHubChild.id].parentId, '__hub__/Zulu');
  assert.equal(nodes[hub.id].parentId, null);
  assert.equal(nodes[hub.id].depth, 0);
  assert.equal(nodes['__hub__/Zulu'].depth, 0);
  assert.equal(nodes[hub.id].isInbox, false);
  assert.equal(nodes[root.id].parentId, hub.id);
  assert.equal(nodes[root.id].depth, 1);
  assert.equal(nodes[levelTwo.id].parentId, root.id);
  assert.equal(nodes[levelTwo.id].depth, 2);
  assert.equal(nodes[deep.id].parentId, levelTwo.id);
  assert.equal(nodes[deep.id].depth, 3);
  assert.equal(nodeMap.get(deep.id), nodes[deep.id]);
  assert.equal(nodes[explicit.id].parentId, levelTwo.id);
  assert.equal(nodes[sqlite.id].parentId, otherRoot.id);
  assert.equal(nodes[sqliteItem.id].parentId, otherRoot.id);
  assert.equal(nodes[inboxChild.id].parentId, root.id);
  assert.equal(nodes[inboxChild.id].project, 'Alpha');
  assert.equal(nodes[inboxChild.id].color, nodes[root.id].color);
  assert.equal(nodes[inboxChild.id].label, 'ad-in.2 Adopted');
  assert.equal(nodes[inboxChild.id].isInbox, false);
  assert.equal(nodes[inboxRoot.id].parentId, null);
  assert.equal(nodes[inboxRoot.id].depth, 1);
  assert.ok(nodes[inboxRoot.id].isInbox);
  assert.ok(!primaryEdges.some(({ target }) => target === inboxRoot.id));
  assert.deepEqual(primaryEdges.filter(({ source }) => source === hub.id).map(({ target }) => target), [root.id, otherRoot.id]);
});

test('sub-hub chains keep project → sub-hub → task edges and leave no orphaned layout nodes', () => {
  const hub = note('Projects/Alpha/Alpha.md', { ad_type: 'project_hub', project: 'Alpha' });
  const sub = note('Projects/Alpha/ad-al.1_Sub Hub.md', {
    ad_type: 'sub_hub', status: 'active', code: 'ad-al.1', task_id: 'sub-active',
    project: 'Alpha', parent: '[[Alpha]]'
  });
  const task = note('Projects/Alpha/ad-al.2_Task.md', {
    code: 'ad-al.2', task_id: 'task-1', parent: 'ad-al.1'
  });
  const archived = note('Projects/Alpha/ad-al.3_Archived Hub.md', {
    ad_type: 'sub_hub', status: 'archived', code: 'ad-al.3', task_id: 'sub-archived',
    project: 'Alpha', parent: '[[Alpha]]'
  });
  const archivedTask = note('Projects/Alpha/ad-al.4_Live Leaf.md', {
    code: 'ad-al.4', task_id: 'task-archived', status: 'in_progress', parent: '[[ad-al.3]]'
  });
  const topology = buildGraphTopology([hub, sub, task, archived, archivedTask], { lang: 'en' });
  const { nodes, primaryEdges } = topology;

  // Sub hubs stay in the existing card bucket so current renderers keep working.
  assert.equal(classifyNode(sub), 'card');
  assert.equal(nodes[sub.id].kind, 'card');
  assert.equal(nodes[sub.id].adType, 'sub_hub');
  assert.equal(nodes[archived.id].kind, 'card');
  assert.equal(nodes[archived.id].adType, 'sub_hub');
  assert.equal(nodes[task.id].kind, 'card');
  assert.equal(nodes[task.id].adType, 'task');
  assert.equal(nodes[hub.id].kind, 'project_hub');
  assert.equal(nodes[hub.id].adType, 'project_hub');

  // Explicit parents build the full multi-hop chain, including under an archived hub.
  assert.equal(nodes[sub.id].parentId, hub.id);
  assert.equal(nodes[task.id].parentId, sub.id);
  assert.equal(nodes[archived.id].parentId, hub.id);
  assert.equal(nodes[archivedTask.id].parentId, archived.id);
  assert.deepEqual([nodes[hub.id].depth, nodes[sub.id].depth, nodes[task.id].depth,
    nodes[archived.id].depth, nodes[archivedTask.id].depth], [0, 1, 2, 1, 2]);
  const pairs = primaryEdges.map(({ source, target }) => source + '|' + target);
  assert.equal(primaryEdges.length, 4);
  for (const [parent, child] of [[hub, sub], [sub, task], [hub, archived], [archived, archivedTask]]) {
    assert.ok(pairs.includes(parent.id + '|' + child.id), parent.id + ' → ' + child.id);
  }

  const layout = computeLayout(topology, applyTimeFilter(topology));
  assert.deepEqual(Object.keys(layout.nodes).sort(),
    [hub.id, sub.id, task.id, archived.id, archivedTask.id].sort());
  assertGeometry(layout);
  for (const id of Object.keys(topology.nodes)) {
    const node = layout.nodes[id];
    assert.ok(node, id + ' was dropped from the layout');
    assert.equal(node.kind, topology.nodes[id].kind, id + ' lost its kind bucket');
    const parentId = topology.nodes[id].parentId;
    if (!parentId) continue;
    assert.ok(layout.nodes[parentId], id + ' was orphaned from ' + parentId);
    assert.equal(node.depth, layout.nodes[parentId].depth + 1, id + ' depth');
  }
  assert.ok(layout.primaryEdges.some(({ source, target }) => source === sub.id && target === task.id));
});

test('cycle detection falls back to the hub or to an independent root', () => {
  const a = note('Projects/Alpha/ad-aa.1_One.md', { parent: 'ad-aa.2' });
  const b = note('Projects/Alpha/ad-aa.2_Two.md', { parent: 'ad-aa.1' });
  const self = note('Projects/Alpha/ad-aa.2.1_Self.md', { parent: 'ad-aa.2.1' });
  const inbox = note('Inbox/ad-in.1_Self.md', { parent: 'ad-in.1' });
  const { nodes, primaryEdges } = buildGraphTopology([self, b, inbox, a]);
  assert.equal(nodes[a.id].parentId, b.id);
  assert.equal(nodes[b.id].parentId, '__hub__/Alpha');
  assert.equal(nodes[self.id].parentId, '__hub__/Alpha');
  assert.equal(nodes[inbox.id].parentId, null);
  assert.equal(nodes[a.id].depth, 2);
  assert.ok(primaryEdges.every(({ source, target }) => nodes[source].depth < nodes[target].depth));
});

test('reference formats resolve lateral edges without duplicating primary edges or relations', () => {
  const parent = note('Projects/A/ad-a.1_Parent.md', { depends_on: 'ad-a.1.2' });
  const child = note('Projects/A/ad-a.1.2_Child.md', {
    depends_on: ['ad-a.1', 'ad-a.1.2', '[[./Projects/B/ad-b.1_Target#Heading|display]]',
      'target-task', 'PIN', 'ad-b.1_Target.md', 'missing'],
    derived_from: '[[Other Note]]'
  });
  const target = note('Projects/B/ad-b.1_Target.md', { task_id: 'target-task', aliases: ['pin'] });
  const other = note('Notes/Other Note.md');
  const { primaryEdges, lateralEdges } = buildGraphTopology([child, other, target, parent]);
  assert.ok(primaryEdges.some(({ source, target }) => source === parent.id && target === child.id));
  assert.deepEqual(lateralEdges, [
    { source: child.id, target: target.id, relation: 'depends_on' },
    { source: child.id, target: other.id, relation: 'derived_from' }
  ]);
});

test('visible weights accumulate bottom-up and radii and edge widths grow to their caps', () => {
  const root = note('Projects/A/ad-a.1_Root.md', { updated_at: NOW - 30 * DAY });
  const recent = note('Projects/A/ad-a.1.3_Recent.md', { updated_at: NOW });
  const older = note('Projects/A/ad-a.1.10_Older.md', { updated_at: NOW - 5 * DAY });
  const topology = buildGraphTopology([older, root, recent]);
  const all = applyTimeFilter(topology);
  const filtered = applyTimeFilter(topology, { preset: '24h', nowMs: NOW });
  assert.equal(all.weights['__hub__/A'], 4);
  assert.equal(all.weights[root.id], 3);
  assert.equal(all.weights[recent.id], 1);
  assert.deepEqual(topology.nodes[root.id].children, [recent.id, older.id]);
  assert.equal(filtered.weights['__hub__/A'], 3);
  assert.equal(filtered.weights[root.id], 2);
  assert.equal(filtered.weights[recent.id], 1);
  assert.equal(filtered.weights[older.id], undefined);
  for (const [kind, cap] of [['project_hub', 26], ['card', 11.5], ['other', 11.5]]) {
    const radius = (weight) => computeNodeRadius({ kind }, weight);
    assert.ok(radius(1) < radius(2));
    assert.equal(radius(1_000_000), cap);
  }
  const hubRadius = (weight) => computeNodeRadius({ kind: 'project_hub' }, weight);
  approximately(hubRadius(4), 4.6 + 2.38 * Math.pow(4, 0.49));
  assert.ok(hubRadius(76) >= 24 && hubRadius(76) <= 26);
  assert.ok(hubRadius(16) < 16);
  assert.ok(hubRadius(3) < 10);
  assert.ok(hubRadius(76) / hubRadius(16) >= 1.55);
  approximately(computeEdgeWidth(5, 1), 1.05);
  assert.ok(computeEdgeWidth(5, 2, 3) > computeEdgeWidth(5, 1, 3));
  assert.equal(computeEdgeWidth(1, 1_000_000, 2, Infinity), 2.6);
  approximately(computeEdgeWidth(5, 3, 2.2, 3), 0.924);
  approximately(computeEdgeWidth(5, 3, 3, 2.2), 0.924);
  approximately(computeEdgeWidth(5, 3, 1, 3), 0.65);
  const layout = computeLayout(topology, filtered);
  assert.equal(layout.nodes[recent.id].path, recent.path);
  const edge = layout.primaryEdges.find(({ target }) => target === recent.id);
  assert.equal(edge.source, root.id);
  approximately(edge.width, 1.05);
  assert.equal(edge.bridge, true);
  const offset = edge.restLength - layout.nodes[root.id].r - layout.nodes[recent.id].r;
  assert.ok(offset >= 11 && offset <= 16);
});

test('card and other-note radii grow continuously and shrink with depth until the floor', () => {
  for (const kind of ['card', 'other']) {
    for (const depth of [1, 2, 3]) {
      const radius = (weight) => computeNodeRadius({ kind, depth }, weight);
      const deeperRadius = (weight) => computeNodeRadius({ kind, depth: depth + 1 }, weight);
      const leaf = 3.2 * Math.pow(0.84, depth - 1);
      const growth = 2.1 * Math.pow(0.76, depth - 1);
      approximately(radius(1), leaf);
      approximately(radius(2), leaf + growth);
      approximately(radius(3), leaf + growth * Math.pow(2, 0.48));
      assert.ok(radius(1 + 1e-9) - radius(1) < 0.001);
      assert.ok(radius(2 + 1e-9) - radius(2 - 1e-9) < 0.001);
      for (let weight = 1; weight <= 15; weight++) {
        if (weight > 1) assert.ok(radius(weight) > radius(weight - 1));
        if (weight < 15) assert.ok(radius(weight + 0.5) > radius(weight) && radius(weight + 0.5) < radius(weight + 1));
        assert.ok(radius(weight) > deeperRadius(weight));
      }
    }
    assert.equal(computeNodeRadius({ kind, depth: 100 }, 1_000_000), 2.2);
    assert.equal(computeNodeRadius({ kind, depth: NaN }, 2), computeNodeRadius({ kind, depth: 1 }, 2));
  }
});

test('every visible parent caps its children across projects and Inbox trees', () => {
  const chain = (folder, code, length) => Array.from({ length }, (_, index) =>
    note(`${folder}/${code}${'.1'.repeat(index)}_Card.md`, { updated_at: NOW - (length - index - 1) * DAY }));
  const items = [
    ...chain('Projects/Tiny', 'ad-t.1', 3),
    ...chain('Projects/Medium', 'ad-m.1', 5),
    ...Array.from({ length: 10 }, (_, i) => note(`Projects/Medium/ad-m.1.${i + 2}_Sibling.md`, { updated_at: NOW })),
    ...chain('Inbox', 'ad-i.1', 5),
    ...chain('其他任务', 'ad-z.1', 4),
  ];
  const topology = buildGraphTopology(items);
  for (const filter of [{}, { preset: '24h', nowMs: NOW }]) {
    const filtered = applyTimeFilter(topology, filter);
    const layout = computeLayout(topology, filtered);
    const { nodes, primaryEdges } = layout;
    assert.equal(primaryEdges.length, items.length - 2);
    let clamped = 0;
    for (const { source, target, width } of primaryEdges) {
      const parent = nodes[source];
      const child = nodes[target];
      const rawRadius = computeNodeRadius(child, child.weight);
      const ceiling = Math.max(2.2, parent.r * 0.74);
      assert.ok(child.r >= 2.2 && child.r <= ceiling + 1e-8, target);
      approximately(child.r, Math.min(rawRadius, ceiling));
      approximately(width, Math.min(computeEdgeWidth(parent.weight, child.weight),
        Math.max(0.65, Math.min(parent.r, child.r) * 0.42)));
      if (child.r < rawRadius) clamped++;
    }
    assert.ok(clamped > 0);
    assert.ok(Object.values(nodes).some(({ depth, r }) => depth === 5 && r === 2.2));
    assertGeometry(layout);
    assertGalaxies(layout);
    assertBeltOrbit(layout, 360);
  }
});

test('project galaxies retain their clockwise order and compact after time filtering', () => {
  const cards = ['10', '2', '1', '3'].map((code) =>
    note('Projects/Alpha/ad-a.' + code + '_Card.md', { updated_at: code === '3' ? NOW - 2 * DAY : NOW }));
  const beta = note('Projects/beta/ad-b.1_Card.md', { updated_at: NOW - 3 * DAY });
  const gamma = note('Projects/Gamma/ad-g.1_Card.md', { updated_at: NOW });
  const omega = note('Projects/Omega/ad-o.1_Card.md', { updated_at: NOW });
  const emptyHub = note('Projects/Empty/Empty.md', { updated_at: NOW });
  const topology = buildGraphTopology([omega, beta, emptyHub, gamma, ...cards]);
  const all = applyTimeFilter(topology);
  const recent = applyTimeFilter(topology, { preset: '24h', nowMs: NOW });
  const full = computeLayout(topology, all);
  const filtered = computeLayout(topology, recent);

  for (const [layout, projectNames] of [[full, ['Alpha', 'beta', 'Gamma', 'Omega']], [filtered, ['Alpha', 'Gamma', 'Omega']]]) {
    assertGeometry(layout);
    assertGalaxies(layout);
    assert.deepEqual(layout.dashboardPos, { x: 0, y: 0 });
    assert.deepEqual(layout.galaxies.map(({ project }) => project), projectNames);
    assert.equal(layout.nodes[emptyHub.id], undefined);
  }
  assert.ok(filtered.bounds.radius < full.bounds.radius);
  const alpha = topology.nodes['__hub__/Alpha'];
  assert.deepEqual(alpha.children.map((id) => topology.nodes[id].code), ['ad-a.1', 'ad-a.2', 'ad-a.3', 'ad-a.10']);
  assert.ok(compareCodes('ad-demo.1', 'ad-demo.1.1') < 0);
  assert.ok(compareCodes('ad-demo.1.2', 'AD-DEMO.1.10') < 0);
  assert.ok(compareCodes('ad-x.2', 'ad-x.10') < 0);
  assert.ok(compareCodes('', 'ad-x.10') > 0);
});

test('project siblings spread around their hub and heavy satellites orbit farther than leaves', () => {
  const heavy = note('Projects/A/ad-a.1_Heavy.md');
  const items = [heavy, ...Array.from({ length: 5 }, (_, i) => note('Projects/A/ad-a.1.' + (i + 1) + '_Satellite.md')),
    ...Array.from({ length: 6 }, (_, i) => note('Projects/A/ad-a.' + (i + 2) + '_Leaf.md'))];
  const topology = buildGraphTopology(items);
  const layout = computeLayout(topology, applyTimeFilter(topology));
  assertGeometry(layout);
  assertGalaxies(layout);
  const hub = layout.nodes['__hub__/A'];
  const satellite = layout.nodes[heavy.id];
  const leaves = items.slice(6).map(({ id }) => layout.nodes[id]);
  approximately(satellite.restLength, distance(hub, satellite));
  for (const leaf of leaves) {
    const offset = leaf.restLength - hub.r - leaf.r;
    assert.ok(offset >= 14 && offset <= 24);
  }
  assert.ok(distance(hub, satellite) > Math.max(...leaves.map((node) => distance(hub, node))));
  const radii = leaves.map((node) => distance(hub, node));
  assert.ok(Math.max(...radii) - Math.min(...radii) > 2);
  const angles = [...leaves, satellite].map((node) => angleBetween(hub, node)).sort((a, b) => a - b);
  const gaps = angles.map((angle, i) => (angles[i + 1] ?? angles[0] + TAU) - angle);
  assert.ok(Math.max(...gaps) < Math.PI);
});

test('project branches keep their descendants in separate territories outside the hub leaf belt', () => {
  const project = 'Projects/A/';
  const hubNote = note(project + 'A.md');
  const branches = [2, 3, 4, 5, 6].map((code, index) => {
    const prefix = project + 'ad-a.' + code;
    const parent = note(prefix + '_Parent.md', { updated_at: NOW });
    const children = Array.from({ length: 5 + index % 4 }, (_, rank) =>
      note(prefix + '.' + (rank + 1) + '_Child.md', { updated_at: NOW - 2 * DAY }));
    children.push(note(prefix + '.1.1_Grandchild.md', { updated_at: NOW - 2 * DAY }));
    return { parent, children };
  });
  const smallParent = note(project + 'ad-a.7_Parent.md', { updated_at: NOW });
  const smallChild = note(project + 'ad-a.7.1_Child.md', { updated_at: NOW });
  const leaves = [1, 8, 9, 10, 11, 12].map((code) => note(project + 'ad-a.' + code + '_Leaf.md'));
  const items = [hubNote, smallParent, smallChild, ...leaves, ...branches.flatMap(({ parent, children }) =>
    [parent, ...children])];
  const topology = buildGraphTopology(items);
  const layout = computeLayout(topology, applyTimeFilter(topology));
  assertGeometry(layout);
  assertGalaxies(layout);

  const { nodes, subGalaxies } = layout;
  assert.deepEqual(subGalaxies.map(({ id }) => id), branches.map(({ parent }) => parent.id));
  const hub = nodes[hubNote.id];
  const centers = [...branches.map(({ parent }) => nodes[parent.id]), nodes[smallParent.id]];
  const start = angleBetween(hub, centers[0]);
  const angles = centers.map((parent) => clockwise(angleBetween(hub, parent), start));
  assert.deepEqual(angles, angles.slice().sort((a, b) => a - b));
  for (const [index, { parent, children }] of branches.entries()) {
    const center = nodes[parent.id];
    const members = [parent, ...children].map(({ id }) => nodes[id]);
    const subGalaxy = subGalaxies[index];
    assert.deepEqual(subGalaxy, {
      id: center.id, hubId: hub.id, project: hub.project, color: center.color,
      cx: center.x, cy: center.y, radius: Math.max(...members.map((node) => distance(center, node) + node.r)),
      weight: members.length
    });
    for (const { id } of children) {
      const child = nodes[id];
      for (const other of centers) {
        if (other !== center) assert.ok(distance(child, center) < distance(child, other));
      }
    }
    const outsiders = [hubNote, smallParent, smallChild, ...leaves,
      ...branches.slice(index + 1).flatMap((branch) => [branch.parent, ...branch.children])];
    for (const member of members) {
      for (const { id } of outsiders) {
        assert.ok(distance(member, nodes[id]) - member.r - nodes[id].r >= 12 - 1e-8);
      }
    }
    for (const other of subGalaxies.slice(index + 1)) {
      assert.ok(Math.hypot(subGalaxy.cx - other.cx, subGalaxy.cy - other.cy) >=
        subGalaxy.radius + other.radius + 14 - 1e-8);
    }
  }
  // Verify zero cross-branch primary-edge intersections (including Hub -> branch rays).
  const branchOfNode = new Map();
  for (const { parent, children } of branches) {
    branchOfNode.set(parent.id, parent.id);
    for (const child of children) branchOfNode.set(child.id, parent.id);
  }
  branchOfNode.set(smallParent.id, smallParent.id);
  branchOfNode.set(smallChild.id, smallParent.id);
  const segIntersects = (a1, a2, b1, b2) => {
    const orient = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    const o1 = orient(a1, a2, b1), o2 = orient(a1, a2, b2);
    const o3 = orient(b1, b2, a1), o4 = orient(b1, b2, a2);
    return (o1 * o2 < 0) && (o3 * o4 < 0);
  };
  for (let i = 0; i < layout.primaryEdges.length; i++) {
    const e1 = layout.primaryEdges[i];
    const b1 = branchOfNode.get(e1.target);
    if (!b1) continue;
    for (let j = i + 1; j < layout.primaryEdges.length; j++) {
      const e2 = layout.primaryEdges[j];
      const b2 = branchOfNode.get(e2.target);
      if (!b2 || b1 === b2) continue;
      if (e1.source === e2.source || e1.source === e2.target || e1.target === e2.source || e1.target === e2.target) continue;
      assert.equal(segIntersects(nodes[e1.source], nodes[e1.target], nodes[e2.source], nodes[e2.target]), false,
        `Cross-branch edge intersection between ${e1.source}->${e1.target} and ${e2.source}->${e2.target}`);
    }
  }
  const recent = computeLayout(topology, applyTimeFilter(topology, { preset: '24h', nowMs: NOW }));
  assert.deepEqual(recent.subGalaxies, []);
});

test('asymmetric crowded project galaxies stay separated, landscape-oriented, and deterministic', () => {
  const items = Array.from({ length: 160 }, (_, i) =>
    note('Projects/Alpha/ad-a.' + (i + 1) + '_Card.md'));
  for (let i = 0; i < 20; i++) items.push(note('Projects/P' + String(i).padStart(2, '0') + '/Card.md'));
  const topology = buildGraphTopology(items);
  const layout = computeLayout(topology, applyTimeFilter(topology));
  assert.equal(layout.galaxies.length, 21);
  assertGeometry(layout);
  assertGalaxies(layout);
  const width = layout.bounds.maxX - layout.bounds.minX;
  const height = layout.bounds.maxY - layout.bounds.minY;
  assert.ok(width / height >= 1.15, `Expected landscape aspect >= 1.15, got ${(width / height).toFixed(2)}`);
  const reversed = buildGraphTopology(items.slice().reverse());
  assert.deepEqual(layout, computeLayout(reversed, applyTimeFilter(reversed)));

  // Also verify multi-project + inbox constellation stays horizontally balanced regardless of anchor index.
  const multi = [
    ...Array.from({ length: 4 }, (_, i) => note('Projects/A/ad-a.' + (i + 1) + '_Card.md')),
    ...Array.from({ length: 4 }, (_, i) => note('Projects/B/ad-b.' + (i + 1) + '_Card.md')),
    ...Array.from({ length: 3 }, (_, i) => note('Projects/C/ad-c.' + (i + 1) + '_Card.md')),
    ...Array.from({ length: 45 }, (_, i) => note('Projects/D/ad-d.' + (i + 1) + '_Card.md')),
    ...Array.from({ length: 5 }, (_, i) => note('Projects/E/ad-e.' + (i + 1) + '_Card.md')),
    ...Array.from({ length: 14 }, (_, i) => note('Projects/F/ad-f.' + (i + 1) + '_Card.md')),
    ...Array.from({ length: 60 }, (_, i) => note('Inbox/ad-in.' + (i + 1) + '_Inbox.md', { updated_at: NOW - i * DAY }))
  ];
  const multiTopo = buildGraphTopology(multi);
  const multiLayout = computeLayout(multiTopo, applyTimeFilter(multiTopo));
  assertGeometry(multiLayout);
  assertGalaxies(multiLayout);
  assert.ok(layoutAspect(multiLayout) >= 1.25);
});

test('rotateBeltPosition circularizes a displaced ellipse and reverses cleanly', () => {
  const belt = { cx: 12, cy: -8, outerRx: 80, outerRy: 40 };
  const quarterTurn = rotateBeltPosition(52, -8, belt, Math.PI / 2);
  approximately(quarterTurn.x, 12);
  approximately(quarterTurn.y, 12);
  const original = rotateBeltPosition(quarterTurn.x, quarterTurn.y, belt, -Math.PI / 2);
  approximately(original.x, 52);
  approximately(original.y, -8);
});

test('the mixed Inbox belt retains project geometry and asteroid clearance through a full orbit', () => {
  const projects = ['Alpha', 'Beta', 'Gamma', 'Delta'].flatMap((project, i) =>
    Array.from({ length: 11 + i * 2 }, (_, j) => note('Projects/' + project + '/ad-p' + i + '.' + (j + 1) + '_Card.md')));
  const inbox = Array.from({ length: 64 }, (_, i) =>
    note('Inbox/ad-in.' + (i + 1) + '_Inbox.md', { updated_at: NOW - i * DAY }));
  const children = [1, 12, 33, 60].flatMap((rank) => [1, 2].map((child) =>
    note('Inbox/ad-in.' + rank + '.' + child + '_Child.md', { updated_at: NOW - rank * DAY })));
  const items = [...projects, ...inbox, ...children];
  const topology = buildGraphTopology(items);
  const filtered = applyTimeFilter(topology);
  const layout = computeLayout(topology, filtered);
  assert.deepEqual(layout, computeLayout(topology, filtered, { inboxMode: 'belt' }));
  const reversed = buildGraphTopology(items.toReversed());
  assert.deepEqual(layout, computeLayout(reversed, applyTimeFilter(reversed)));
  assertGeometry(layout);
  assertGalaxies(layout);
  assertBeltOrbit(layout);
  assert.ok(layoutAspect(layout) >= 1.25);

  const belt = layout.galaxies.find(({ kind }) => kind === 'inbox_belt');
  const innerProjects = layout.galaxies.filter(({ kind }) => kind === 'project');
  assert.equal(layout.galaxies.length, innerProjects.length + 1);
  assert.equal(belt.weight, inbox.length + children.length);
  const projectOnly = computeLayout(topology, applyTimeFilter(topology, {
    projects: innerProjects.map(({ project }) => project)
  }));
  const firstHub = innerProjects[0].hubId;
  for (const node of Object.values(projectOnly.nodes)) {
    approximately(layout.nodes[node.id].x - layout.nodes[firstHub].x, node.x - projectOnly.nodes[firstHub].x);
    approximately(layout.nodes[node.id].y - layout.nodes[firstHub].y, node.y - projectOnly.nodes[firstHub].y);
  }
  const band = Math.max(44, Math.min(82, 24 + 4.8 * Math.sqrt(belt.weight)));
  approximately(belt.outerRx - belt.innerRx, band);
  approximately(belt.outerRy - belt.innerRy, band * belt.outerRy / belt.outerRx);
  const center = { x: belt.cx, y: belt.cy };
  const sectors = new Set(inbox.slice(0, 12).map(({ id }) =>
    Math.floor(clockwise(angleBetween(center, layout.nodes[id]), 0) * 4 / TAU)));
  assert.equal(sectors.size, 4);
  for (const child of children) {
    const edge = layout.primaryEdges.find(({ target }) => target === child.id);
    assert.ok(edge);
    assert.equal(edge.clusterId, belt.id);
    assert.ok(distance(layout.nodes[edge.source], layout.nodes[child.id]) <= edge.restLength * 1.65);
  }
  const beltMembers = Object.values(layout.nodes).filter(({ clusterId }) => clusterId === belt.id);
  for (const [i, node] of beltMembers.entries()) {
    for (const other of beltMembers.slice(i + 1)) {
      assert.ok(distance(node, other) >= node.r + other.r + 6.5 - 1e-8);
    }
  }
});

test('a sparse mixed belt stays landscape and an Inbox-only filter packs a filled cloud', () => {
  const project = note('Projects/Alpha/ad-a.1_Alpha.md', { updated_at: NOW });
  const inbox = Array.from({ length: 35 }, (_, i) =>
    note('Inbox/ad-in.' + (i + 1) + '_Inbox.md', { updated_at: NOW - i * DAY }));
  const child = note('Inbox/ad-in.1.1_Child.md', { updated_at: NOW });
  const sparse = buildGraphTopology([project, inbox[0], child]);
  const mixed = computeLayout(sparse, applyTimeFilter(sparse));
  assertGeometry(mixed);
  assertGalaxies(mixed);
  assertBeltOrbit(mixed);
  assert.ok(layoutAspect(mixed) >= 1.25);

  const wideBranch = [
    ...Array.from({ length: 25 }, (_, i) => note('Projects/Project0/ad-p.1.' + (i + 1) + '_Card.md')),
    note('Inbox/ad-i.1_Root.md'),
    ...Array.from({ length: 10 }, (_, i) => i + 1).flatMap((i) => [
      note('Inbox/ad-i.1.' + i + '_Child.md'),
      ...(i % 2 ? [note('Inbox/ad-i.1.' + i + '.1_Child.md')] : [])
    ])
  ];
  const wideTopology = buildGraphTopology(wideBranch);
  const widened = computeLayout(wideTopology, applyTimeFilter(wideTopology));
  assertGeometry(widened);
  assertGalaxies(widened);
  assertBeltOrbit(widened);
  assert.ok(layoutAspect(widened) >= 1.25);

  const topology = buildGraphTopology([project, child, ...inbox]);
  const filtered = applyTimeFilter(topology, { projects: [INBOX_FILTER_KEY] });
  const cloud = computeLayout(topology, filtered);
  assertGeometry(cloud);
  assertGalaxies(cloud);
  assert.deepEqual(cloud.galaxies.map(({ kind }) => kind), ['inbox']);
  const [galaxy] = cloud.galaxies;
  assert.equal(galaxy.weight, inbox.length + 1);
  assert.ok(layoutAspect(cloud) >= 1.35 && layoutAspect(cloud) <= 1.55);
  const center = { x: galaxy.cx, y: galaxy.cy };
  const roots = inbox.map(({ id }) => cloud.nodes[id]);
  assertRecencyGradient(roots, center);
  assert.ok(distance(roots[0], center) <= 0.15 * galaxy.radius);
  assert.equal(cloud.nodes[child.id].clusterId, galaxy.id);
  assert.equal(cloud.primaryEdges.find(({ target }) => target === child.id).source, inbox[0].id);
  assert.equal(cloud.nodes[project.id], undefined);
  const legacy = computeLayout(topology, filtered, { inboxMode: 'clusters' });
  assert.deepEqual(legacy.galaxies.map(({ kind }) => kind), ['inbox', 'inbox']);
  assertGeometry(legacy);
  assertGalaxies(legacy);
});

test('inbox companions partition roots by recency and keep inbox children in their parent cluster', () => {
  const projectRoot = note('Projects/A/ad-a.1_Card.md', { updated_at: NOW });
  const projectChild = note('Projects/A/ad-a.1.1_Card.md', { updated_at: NOW });
  const inbox = Array.from({ length: 67 }, (_, i) =>
    note('Inbox/ad-in.' + (i + 1) + '_Inbox.md', { updated_at: NOW - i * DAY }));
  const child = note('Inbox/ad-in.1.1_Child.md', { updated_at: NOW });
  for (const [count, expected] of [[0, 0], [3, 1], [18, 1], [19, 2], [55, 2], [56, 3], [67, 3]]) {
    const selected = inbox.slice(0, count);
    const items = count ? [projectRoot, projectChild, child, ...selected] : [projectRoot, projectChild];
    const topology = buildGraphTopology(items);
    const layout = computeLayout(topology, applyTimeFilter(topology), { inboxMode: 'clusters' });
    assertGeometry(layout);
    assertGalaxies(layout);
    const companions = layout.galaxies.filter(({ kind }) => kind === 'inbox');
    assert.equal(companions.length, expected);
    for (const [i, cluster] of companions.entries()) {
      const center = { x: cluster.cx, y: cluster.cy };
      const roots = selected.slice(Math.ceil(i * count / expected), Math.ceil((i + 1) * count / expected))
        .map(({ id }) => layout.nodes[id]);
      for (const node of roots) {
        assert.equal(node.clusterId, cluster.id);
        assert.equal(node.color, INBOX_COLOR);
        assert.equal(node.depth, 1);
        assert.ok(node.isInbox);
        assert.ok(!layout.primaryEdges.some(({ target }) => target === node.id));
      }
      const distances = roots.map((node) => distance(center, node));
      const quartile = Math.max(1, Math.floor(roots.length / 4));
      const sum = (list) => list.reduce((total, value) => total + value, 0);
      assert.ok(sum(distances.slice(0, quartile)) < sum(distances.slice(-quartile)));
    }
    if (count > 0) {
      assert.equal(layout.nodes[child.id].depth, 2);
      assert.equal(layout.nodes[child.id].clusterId, layout.nodes[inbox[0].id].clusterId);
      assert.ok(layout.primaryEdges.some(({ source, target }) => source === inbox[0].id && target === child.id));
      assert.ok(!layout.primaryEdges.some(({ source, target }) =>
        layout.nodes[source].kind === 'project_hub' && layout.nodes[target].isInbox));
    }
  }
});

test('live springs pull connected nodes, part nearby nodes, and settle after release', () => {
  const liveNode = (id, x, y, r) => ({ id, x, y, vx: 0, vy: 0, homeX: x, homeY: y, r, clusterId: 'project' });
  const hub = liveNode('hub', 0, 0, 12);
  const child = liveNode('child', 42, 0, 4);
  const neighbor = liveNode('neighbor', 70, 64, 6);
  const liveNodes = { hub, child, neighbor };
  const edges = [{ source: hub.id, target: child.id, restLength: 42 }];
  const drag = { pinnedId: hub.id, pinnedX: 42, pinnedY: 64 };
  const first = stepLivePhysics(liveNodes, edges, drag);
  assert.equal(first.liveNodes, liveNodes);
  assert.ok(!first.settled);
  assert.ok(child.y > 0);
  assert.deepEqual([hub.x, hub.y, hub.vx, hub.vy], [42, 64, 0, 0]);
  assert.ok(distance(neighbor, hub) > 28);
  for (let step = 0; step < 40; step++) stepLivePhysics(liveNodes, edges, drag);
  for (const [a, b] of [[hub, child], [hub, neighbor], [child, neighbor]]) {
    assert.ok(distance(a, b) >= a.r + b.r);
  }
  let result;
  for (let step = 0; step < 100; step++) {
    result = stepLivePhysics(liveNodes, edges);
    assert.ok(Object.values(liveNodes).every(({ vx, vy }) => Math.hypot(vx, vy) <= 28 + 1e-8));
  }
  assert.ok(result.settled);
  assert.ok(result.energy < 0.02);
  for (const node of Object.values(liveNodes)) {
    assert.ok(distance(node, { x: node.homeX, y: node.homeY }) < 0.25);
  }
});

test('every time preset respects inclusive limits, custom open ends, and date-field selection', () => {
  const ages = [-1, 0, 1, 7, 30, 120, 360, 361];
  const items = ages.map((age, i) =>
    note('Inbox/ad-t.' + i + '_Time.md', { updated_at: NOW - age * DAY, created_at: NOW - (age + 7) * DAY }));
  const topology = buildGraphTopology(items);
  const ids = (...selected) => selected.map((age) => items[ages.indexOf(age)].id);
  const sorted = (iterable) => [...iterable].sort();
  const expect = (opts, expected) => {
    const filtered = applyTimeFilter(topology, { nowMs: NOW, ...opts });
    const matched = sorted(expected);
    assert.deepEqual(sorted(filtered.matchedNodeIds), matched);
    assert.deepEqual(sorted(filtered.visibleNodeIds), matched);
    assert.equal(filtered.bridgeNodeIds.size, 0);
    assert.deepEqual(filtered.stats, { total: items.length, visible: matched.length, matched: matched.length, bridges: 0 });
  };
  expect({ preset: 'all' }, ids(...ages));
  for (const [preset, cutoff] of [['24h', 1], ['7d', 7], ['30d', 30], ['120d', 120], ['360d', 360]]) {
    expect({ preset }, ids(...ages.filter((age) => age >= 0 && age <= cutoff)));
  }
  expect({ preset: 'custom', fromMs: NOW - 30 * DAY, toMs: NOW - 7 * DAY }, ids(7, 30));
  expect({ preset: 'custom', fromMs: NOW }, ids(-1, 0));
  expect({ preset: 'custom', toMs: NOW - 360 * DAY }, ids(360, 361));
  expect({ preset: 'custom' }, ids(...ages));
  expect({ preset: '7d', timeField: 'created_at' }, ids(-1, 0));
});

test('three direct coordinator hops keep all four nodes in graph topology and layout', () => {
  const project = 'Atlas Docs';
  const prefix = 'Projects/' + project + '/';
  const chain = [
    note(prefix + project + '.md', { ad_type: 'project_hub', project }),
    note(prefix + 'ad-at.1_Baselines.md', { ad_type: 'sub_hub', project, code: 'ad-at.1', status: 'active' }),
    note(prefix + 'ad-at.1.4_Guide.md', {
      ad_type: 'sub_hub', project, code: 'ad-at.1.4', parent: 'ad-at.1', status: 'active',
    }),
    note(prefix + 'ad-at.1.4.0.1_Proof.md', {
      project, code: 'ad-at.1.4.0.1', parent: 'ad-at.1.4', status: 'closed',
    }),
  ];
  assert.equal(buildGraphTopology(chain, { showHistory: false }).primaryEdges.length, 2);
  assert.ok(isExcludedGraphFile('Accepted.md', { status: 'completed', review_status: 'passed' }, { showHistory: false }));
  assert.ok(!isExcludedGraphFile('Accepted.md', { status: 'completed', review_status: 'pending' }));
  assert.ok(!isExcludedGraphFile('Cancelled.md', { status: 'cancelled' }, { showCancelled: true }));
  const topology = buildGraphTopology(chain);
  const edges = chain.slice(1).map((node, index) => [chain[index].id, node.id]);
  const sortedEdges = (items) => items.map(({ source, target }) => [source, target]).sort();
  assert.deepEqual(sortedEdges(topology.primaryEdges), edges.sort());
  const visible = applyTimeFilter(topology, { preset: 'all', nowMs: NOW });
  assert.deepEqual(sortedEdges(visible.visiblePrimaryEdges), edges);
  const layout = computeLayout(topology, visible);
  assert.deepEqual(Object.keys(layout.nodes).sort(), chain.map(({ id }) => id).sort());
  assertGeometry(layout);
});

test('filtered layouts protect ancestor bridges, independently match visible real hubs, and gate lateral edges', () => {
  const activeHub = note('Projects/Live/Live.md', { updated_at: NOW });
  const emptyHub = note('Projects/Hidden/Hidden.md', { updated_at: NOW });
  const root = note('Projects/Live/ad-l.1_Root.md', { updated_at: NOW - 9 * DAY });
  const child = note('Projects/Live/ad-l.1.1_Child.md', { updated_at: NOW - 8 * DAY });
  const leaf = note('Projects/Live/ad-l.1.1.2_Leaf.md', { updated_at: NOW, depends_on: ['ad-t.1', 'ad-t.2'] });
  const hit = note('Inbox/ad-t.1_Visible.md', { updated_at: NOW });
  const miss = note('Inbox/ad-t.2_Hidden.md', { updated_at: NOW - 2 * DAY });
  const topology = buildGraphTopology([emptyHub, root, child, activeHub, leaf, hit, miss]);
  const filtered = applyTimeFilter(topology, { preset: '24h', nowMs: NOW });
  assert.deepEqual(filtered.bridgeNodeIds, new Set([root.id, child.id]));
  assert.deepEqual(filtered.matchedNodeIds, new Set([activeHub.id, leaf.id, hit.id]));
  assert.deepEqual(filtered.stats, { total: 7, visible: 5, matched: 3, bridges: 2 });
  assert.ok(!filtered.visibleNodeIds.has(emptyHub.id));
  assert.ok(!filtered.visibleNodeIds.has(miss.id));
  assert.deepEqual(filtered.visibleLateralEdges, [{ source: leaf.id, target: hit.id, relation: 'depends_on' }]);
  assert.ok(filtered.visiblePrimaryEdges.some(({ source, target }) => source === child.id && target === leaf.id));
  const virtual = buildGraphTopology([root, child, leaf]);
  const virtualFiltered = applyTimeFilter(virtual, { preset: '24h', nowMs: NOW });
  assert.ok(virtualFiltered.bridgeNodeIds.has('__hub__/Live'));
  assertGeometry(computeLayout(topology, filtered));
});

test('project filters compose with time, preserve inbox and hub behavior, and gate cross-project links', () => {
  const root = note('Projects/Alpha/ad-a.1_Root.md', { updated_at: NOW - 9 * DAY });
  const leaf = note('Projects/Alpha/ad-a.1.1_Leaf.md', { updated_at: NOW, depends_on: ['ad-b.1', 'ad-i.1'] });
  const beta = note('Projects/Beta/ad-b.1_Beta.md', { updated_at: NOW });
  const inbox = note('Inbox/ad-i.1_Inbox.md', { updated_at: NOW });
  const inboxChild = note('Inbox/ad-i.1.1_Child.md', { updated_at: NOW });
  const topology = buildGraphTopology([root, leaf, beta, inbox, inboxChild]);
  const filter = (projects, preset = 'all') => applyTimeFilter(topology, { projects, preset, nowMs: NOW });
  const alphaHub = '__hub__/Alpha';
  const betaHub = '__hub__/Beta';
  const all = filter(undefined);
  assert.deepEqual(filter(null), all);
  assert.deepEqual(filter([]), all);
  assert.equal(all.visibleLateralEdges.length, 2);

  const alpha = filter(['Alpha']);
  assert.deepEqual(alpha.matchedNodeIds, new Set([root.id, leaf.id, alphaHub]));
  assert.deepEqual(alpha.visibleNodeIds, alpha.matchedNodeIds);
  assert.deepEqual(alpha.visibleLateralEdges, []);
  assert.equal(alpha.visiblePrimaryEdges.length, 2);
  const layout = computeLayout(topology, alpha);
  assert.deepEqual(layout.galaxies.map((g) => g.project), ['Alpha']);
  assertGeometry(layout);
  assertGalaxies(layout);

  const multi = filter(['Alpha', 'Beta']);
  assert.deepEqual(multi.visibleNodeIds, new Set([root.id, leaf.id, beta.id, alphaHub, betaHub]));
  assert.deepEqual(multi.visibleLateralEdges, [{ source: leaf.id, target: beta.id, relation: 'depends_on' }]);
  assert.deepEqual(filter([INBOX_FILTER_KEY]).visibleNodeIds, new Set([inbox.id, inboxChild.id]));

  const recent = filter(['Alpha', INBOX_FILTER_KEY], '24h');
  assert.deepEqual(recent.matchedNodeIds, new Set([leaf.id, inbox.id, inboxChild.id]));
  assert.deepEqual(recent.bridgeNodeIds, new Set([alphaHub, root.id]));
  assert.deepEqual(recent.visibleLateralEdges, [{ source: leaf.id, target: inbox.id, relation: 'depends_on' }]);
  assert.deepEqual(filter(['Unknown']).visibleNodeIds, new Set());
});

test('a cross-project ancestor stays a bridge when its hub is filtered out', () => {
  const parent = note('Projects/Beta/ad-b.1_Parent.md', { updated_at: NOW });
  const child = note('Projects/Alpha/ad-a.1_Child.md', { parent: 'ad-b.1', updated_at: NOW });
  const topology = buildGraphTopology([parent, child]);
  const filtered = applyTimeFilter(topology, { projects: ['Alpha'], nowMs: NOW });
  assert.deepEqual(filtered.matchedNodeIds, new Set([child.id]));
  assert.deepEqual(filtered.bridgeNodeIds, new Set([parent.id]));
  assert.deepEqual(filtered.visibleNodeIds, new Set([parent.id, child.id]));
  assert.deepEqual(filtered.visiblePrimaryEdges, [{ source: parent.id, target: child.id }]);
  const layout = computeLayout(topology, filtered);
  assert.equal(layout.primaryEdges[0].bridge, true);
  assertGeometry(layout);
  assertGalaxies(layout);
});

test('project colors honor frontmatter, exact preset path (color.rgb schema), then the wrapping palette', () => {
  const alpha = note('项目/甲/甲.md', { graph_color: '#12aBcD' });
  const beta = note('项目/乙/乙.md', { graph_color: '#f00' });
  const gamma = note('项目/丙/丙.md');
  const preset = { global: { colorGroups: [
    { query: 'path:"项目/甲/"', color: { a: 1, rgb: 0xabcdef } },
    { query: 'path:"项目/乙外/"', color: { a: 1, rgb: 0x111111 } },
    { query: 'tag:#x path:"项目/乙/"', color: { a: 1, rgb: 0xab } },
    { query: 'path:"项目/丙/"', color: { a: 1, rgb: 0x7e69a3 } },
    { query: 'path:"Projects/P/"', color: { a: 1, rgb: -1 } }
  ] } };
  const topology = buildGraphTopology([beta, alpha, gamma], { preset, lang: 'zh' });
  assert.equal(topology.colors.dashboard, DASHBOARD_COLOR);
  assert.equal(topology.colors.inbox, INBOX_COLOR);
  assert.equal(topology.nodes[alpha.id].color, '#12ABCD');
  assert.equal(topology.nodes[beta.id].color, '#0000AB');
  assert.equal(topology.nodes[gamma.id].color, '#7E69A3');
  const projects = Array.from({ length: 9 }, (_, i) => ({ name: 'P' + i, folderPath: 'Projects/P' + i }));
  const resolved = resolveProjectColorMap(projects, preset);
  assert.equal(resolved.projects.P0, PROJECT_GALAXY_PALETTE[0]);
  assert.equal(resolved.projects.P7, PROJECT_GALAXY_PALETTE[7]);
  assert.equal(resolved.projects.P8, PROJECT_GALAXY_PALETTE[0]);
});

test('short labels strip redundant prefixes and clip by Unicode code point', () => {
  assert.equal(formatShortLabel(note('Dashboard.md')), 'Dashboard');
  assert.equal(formatShortLabel({ ...note('Projects/Alpha/Alpha.md'), label: 'Alias' }), 'Alias');
  assert.equal(formatShortLabel(note('Projects/Alpha/ad-a.2_Alpha：a.2 — 甲 乙 丙 丁 戊 己 😀 庚.md')),
    'ad-a.2 甲乙丙丁戊己😀…');
  assert.equal(formatShortLabel({ ...note('Inbox/ad-t.2_Label.md'), title: 'Alpha: X', project: 'Alpha' }),
    'ad-t.2 Alpha:X');
  assert.equal(formatShortLabel(note('Notes/一二三四五六七八😀十.md')), '一二三四五六七八😀…');
  assert.equal(formatShortLabel(note('Notes/一二三四五六七八😀.md')), '一二三四五六七八😀');
});

test('interpolation clamps time and eases positions, radii, and alpha from parents or dashboard', () => {
  const prev = {
    nodes: { parent: { x: 10, y: 20, r: 4 }, leave: { x: 40, y: 60, r: 8 } },
    primaryEdges: [], dashboardPos: { x: 1, y: 2 }
  };
  const next = {
    nodes: { parent: { x: 18, y: 28, r: 12 }, enter: { x: 26, y: 44, r: 8 }, inbox: { x: 9, y: 10, r: 4 } },
    primaryEdges: [{ source: 'parent', target: 'enter' }], dashboardPos: { x: 8, y: 12 }
  };
  const start = interpolateLayouts(prev, next, 0);
  assert.deepEqual(start.parent, { x: 10, y: 20, r: 4, alpha: 1 });
  assert.deepEqual(start.enter, { x: 10, y: 20, r: 0, alpha: 0 });
  assert.deepEqual(start.inbox, { x: 1, y: 2, r: 0, alpha: 0 });
  assert.deepEqual(interpolateLayouts(prev, next, -1), start);
  const middle = interpolateLayouts(prev, next, 0.5);
  assert.deepEqual(middle.parent, { x: 17, y: 27, r: 11, alpha: 1 });
  assert.deepEqual(middle.enter, { x: 24, y: 41, r: 7, alpha: 0.875 });
  assert.deepEqual(middle.leave, { x: 12, y: 18, r: 1, alpha: 0.125 });
  const end = interpolateLayouts(prev, next, 1);
  assert.deepEqual(end.parent, { ...next.nodes.parent, alpha: 1 });
  assert.deepEqual(end.enter, { ...next.nodes.enter, alpha: 1 });
  assert.deepEqual(end.leave, { ...next.dashboardPos, r: 0, alpha: 0 });
  assert.deepEqual(interpolateLayouts(prev, next, 2), end);
});

test('impossible calendar and clock timestamps reject rollover and fall back', () => {
  assert.equal(parseTimestampMs('2026-02-30', 999), 999);
  assert.equal(parseTimestampMs('2026-06-10 25:05:00', 888), 888);
  assert.equal(parseTimestampMs('2026-02-30T10:00:00Z', 777), 777);
  assert.equal(parseTimestampMs('2026-04-31 12:00:00', 666), 666);
  assert.equal(parseTimestampMs('2026-2-30', 555), 555);
  assert.equal(parseTimestampMs('02/30/2026', 444), 444);
  assert.equal(parseTimestampMs('2026-02-30 12:00:00 UTC', 333), 333);
  assert.equal(parseTimestampMs('2026-02-30 12:00:00 GMT+0800', 222), 222);
  assert.equal(parseTimestampMs('2026-02-30 12:00:00 GMT+08:00', 111), 111);
  assert.ok(parseTimestampMs('2026-02-28 23:59:59', 0) > 0);
});

test('explicit parent cannot bypass hierarchy onto Dashboard or skip code-prefix card ancestor', () => {
  const dash = note('Dashboard.md');
  const hub = note('Projects/Alpha/Alpha.md');
  const level1 = note('Projects/Alpha/ad-a.1_Root.md');
  const deepBypass = note('Projects/Alpha/ad-a.1.2_Deep.md', { parent: '[[Alpha]]' });
  const inboxBypass = note('Inbox/ad-in.9_Rogue.md', { parent: '[[Dashboard]]' });
  const chineseBypass = note('Projects/Alpha/ad-a.1.4_Chinese.md', { parent: '工作台.md' });
  const dbParentNode = note('Projects/Alpha/ad-a.9_DbParent.md', { task_id: 'db-parent-9' });
  const maskedSqlite = note('Projects/Alpha/ad-a.1.3_Masked.md', { parent: 'Dashboard.md' });
  const topology = buildGraphTopology([dash, hub, level1, deepBypass, inboxBypass, dbParentNode, maskedSqlite, chineseBypass], {
    lang: 'en',
    dbTasksByPath: { [maskedSqlite.id]: { id: 'masked-3', parent_id: 'db-parent-9' } },
    dbTasksById: { 'db-parent-9': { mirrorPath: dbParentNode.path } }
  });
  assert.equal(topology.nodes[deepBypass.id].parentId, level1.id);
  assert.equal(topology.nodes[maskedSqlite.id].parentId, dbParentNode.id);
  assert.equal(topology.nodes[chineseBypass.id].parentId, level1.id);
  assert.equal(topology.nodes[inboxBypass.id].parentId, null);
  assert.equal(topology.nodes[inboxBypass.id].isInbox, true);
  assert.ok(!topology.primaryEdges.some((e) => e.source === dash.id && e.target === inboxBypass.id));
  assert.ok(!topology.primaryEdges.some((e) => e.source === hub.id && e.target === deepBypass.id));
});

test('graph-view reads WAL SQLite without sidecars, fits asymmetric bounds, and keeps rapid transitions continuous', (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const graphLayout = require('../.obsidian/plugins/deck-office/graph-layout.js');

  const scratch = path.join(__dirname, 'state', 'runs');
  fs.mkdirSync(scratch, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(scratch, 'ad-graph-wal-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const stateDir = path.join(tmpDir, '.agentdeck', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, 'agentdeck.db');
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE tasks(id TEXT PRIMARY KEY, agent TEXT, status TEXT, parent_id TEXT, mirror_path TEXT)");
  db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?)").run('p1', 'codex', 'closed', null, 'Projects/A/ad-a.1_Root.md');
  db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?)").run('c1', 'dsh', 'open', 'p1', 'Projects/A/ad-a.2_Child.md');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  // Remove any sidecar files to replicate WAL-mode DB without -wal/-shm.
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
  }

  let savedLayout = 0;
  const GraphView = createGraphViewClass({ ItemView: class {}, layoutEngine: graphLayout });
  const view = new GraphView({}, { root: tmpDir, lang: 'en', readGraphPreset: () => null });
  view.width = 900;
  view.height = 620;
  view.app = { workspace: { requestSaveLayout: () => { savedLayout += 1; } } };

  // 1. WAL DB without sidecars reads cleanly without creating sidecars.
  const links = view.readDatabaseLinks();
  assert.equal(links.byId.c1?.parentId, 'p1');
  assert.equal(links.byPath['Projects/A/ad-a.1_Root.md']?.id, 'p1');
  assert.equal(fs.existsSync(dbPath + '-wal'), false);
  assert.equal(fs.existsSync(dbPath + '-shm'), false);

  view.current = { nodes: {}, bounds: { minX: -560, maxX: 540, minY: -180, maxY: 560, cx: 0, cy: 0, radius: 580 } };

  // 2. Asymmetric fitToBounds never clips even when required zoom < 0.18, and wheel preserves floor.
  view.fitToBounds(view.current.bounds, false);
  assert.ok(Math.abs(view.current.bounds.maxY - view.camera.y) * view.camera.zoom <= view.height / 2);
  assert.ok(Math.abs(view.current.bounds.minX - view.camera.x) * view.camera.zoom <= view.width / 2);
  view.width = 475;
  view.height = 620;
  const hugeBounds = { minX: -1800, maxX: 1800, minY: -1800, maxY: 1800, cx: 0, cy: 0, radius: 1800 };
  view.fitToBounds(hugeBounds, false);
  assert.ok(view.camera.zoom < 0.18);
  assert.ok(1800 * view.camera.zoom <= view.width / 2);

  // 3. Custom date change validates impossible dates, refits, and requests layout save.
  view.refresh = () => {};
  view.setCustomDates('2026-02-30', '2026-12-10');
  assert.equal(view.filter.fromDate, '');
  assert.equal(view.filter.toDate, '2026-12-10');
  assert.ok(savedLayout >= 1);

  // 4. Mid-transition snapshot preserves live interpolated positions, node alpha, and edge fade with zero flash.
  const prev = {
    nodes: {
      a: { id: 'a', x: 0, y: 0, r: 8, kind: 'card' },
      gone: { id: 'gone', x: 50, y: 0, r: 6, kind: 'card' }
    },
    primaryEdges: [{ source: 'a', target: 'gone', width: 2, bridge: false }],
    dashboardPos: { x: 0, y: 0 }
  };
  const next = {
    nodes: { a: { id: 'a', x: 100, y: 0, r: 8, kind: 'card' } },
    primaryEdges: [],
    dashboardPos: { x: 0, y: 0 }
  };
  view.current = next;
  view.transition = { prev, next, t: 0.5 };
  const midSnap = view.snapshotCurrentLayout();
  assert.equal(midSnap.nodes.a.x, graphLayout.interpolateLayouts(prev, next, 0.5).a.x);
  assert.equal(midSnap.nodes.gone.alpha, 0.125);
  assert.equal(midSnap.primaryEdges[0].fade, 0.5);
  const nextStart = graphLayout.interpolateLayouts(midSnap, next, 0);
  assert.equal(nextStart.gone.alpha, 0.125);
});

function graphViewDocument() {
  const listeners = new Map();
  const mediaListeners = new Map();
  const motion = {
    matches: false,
    addEventListener: (type, callback) => mediaListeners.set(type, callback),
    removeEventListener(type, callback) {
      assert.equal(mediaListeners.get(type), callback);
      mediaListeners.delete(type);
    }
  };
  const doc = {
    hidden: false,
    defaultView: { matchMedia: () => motion },
    addEventListener: (type, callback) => listeners.set(type, callback),
    removeEventListener(type, callback) {
      assert.equal(listeners.get(type), callback);
      listeners.delete(type);
    },
    createElement() {
      const handlers = new Map();
      const classes = new Set();
      return {
        ownerDocument: doc, dataset: {}, style: {}, attributes: {}, children: [],
        classList: {
          add: (key) => classes.add(key),
          remove: (key) => classes.delete(key),
          toggle: (key, active) => active ? classes.add(key) : classes.delete(key),
          contains: (key) => classes.has(key)
        },
        setAttribute(key, value) { this.attributes[key] = value; },
        addEventListener(event, callback) { handlers.set(event, callback); },
        removeEventListener(event) { handlers.delete(event); },
        getBoundingClientRect() { return { left: 0, top: 0 }; },
        click() { handlers.get('click')(); },
        appendChild(child) { this.children.push(child); },
        replaceChildren(...children) { this.children = children; }
      };
    }
  };
  return { doc, listeners, motion, mediaListeners };
}

test('project chips inside the popover filter, refit, persist, and prune removed choices', async () => {
  const { doc } = graphViewDocument();
  const GraphView = createGraphViewClass({ ItemView: class {} });
  const view = new GraphView({}, { lang: 'en' });
  const alpha = note('Projects/Alpha/ad-a.1_Alpha.md', { updated_at: Date.now() - 1000 });
  const beta = note('Projects/Beta/ad-b.1_Beta.md', { updated_at: Date.now() - 1000 });
  const inbox = note('Inbox/ad-i.1_Inbox.md', { updated_at: Date.now() - 1000 });
  let items = [alpha, beta, inbox];
  let saves = 0;
  const fits = [];
  view.app = { workspace: { requestSaveLayout: () => { saves += 1; } } };
  view.contentEl = doc.createElement();
  view.containerEl = doc.createElement();
  view.collectItems = () => items;
  view.attachCanvasEvents = () => {};
  view.resize = () => {};
  view.draw = () => {};
  view.reducedMotion = () => true;
  view.fitToBounds = (...args) => fits.push(args);
  await view.onOpen();

  assert.equal(view.popoverEl.hidden, true);
  assert.deepEqual(view.presetButtons.map(({ dataset }) => dataset.preset), ['all', '24h', '7d', '30d', '120d', '360d', 'custom']);
  view.triggerEl.click();
  assert.equal(view.popoverEl.hidden, false);
  const visibleControls = view.popoverEl.children.filter((child) => !child.hidden);
  assert.equal(visibleControls.at(-2).className, 'ad-graph-timefield-row');
  const section = visibleControls.at(-1);
  assert.equal(section.children[0].textContent, 'Projects');
  assert.equal(section.children[1], view.projectListEl);
  const [all, a, b, i] = view.projectListEl.children;
  assert.deepEqual([all, a, b, i].map((chip) => chip.dataset.project), ['', 'Alpha', 'Beta', INBOX_FILTER_KEY]);
  assert.equal(a.children[0].style.background, view.topology.colors.projects.Alpha);
  assert.equal(i.children[0].style.background, INBOX_COLOR);
  assert.equal(view.triggerLabelEl.textContent, 'All');
  assert.equal(all.attributes['aria-pressed'], 'true');

  a.click();
  assert.deepEqual(view.filter.projects, ['Alpha']);
  assert.deepEqual(view.filtered.visibleNodeIds, new Set([alpha.id, '__hub__/Alpha']));
  assert.equal(view.triggerLabelEl.textContent, 'Alpha');
  assert.equal(a.classList.contains('is-active'), true);
  assert.equal(all.attributes['aria-pressed'], 'false');
  assert.equal(view.projectListEl.children[1], a);
  assert.deepEqual(fits.at(-1), [view.current.bounds, true]);
  assert.equal(saves, 1);

  b.click();
  assert.equal(view.triggerLabelEl.textContent, '2 projects');
  view.presetButtons.find((chip) => chip.dataset.preset === '7d').click();
  assert.equal(view.triggerLabelEl.textContent, '7d · 2 projects');
  b.click();
  assert.equal(view.triggerLabelEl.textContent, '7d · Alpha');
  a.click();
  assert.deepEqual(view.filter.projects, []);
  assert.equal(view.triggerLabelEl.textContent, '7d');
  i.click();
  assert.equal(view.triggerLabelEl.textContent, '7d · Inbox');
  all.click();
  assert.deepEqual(view.filter.projects, []);
  assert.equal(view.triggerLabelEl.textContent, '7d');

  await view.setState({ preset: 'all', projects: [' Alpha ', 'Alpha', INBOX_FILTER_KEY, 'Removed', '', ' ', null, 3] });
  const saved = view.getState();
  assert.deepEqual(saved.projects, ['Alpha', INBOX_FILTER_KEY]);
  const restored = new GraphView({}, { lang: 'zh' });
  await restored.setState(saved);
  assert.deepEqual(restored.getState(), saved);
  assert.equal(restored.filterLabel(restored.strings()), '2 项目');
  await restored.setState({ ...saved, projects: [INBOX_FILTER_KEY] });
  assert.equal(restored.filterLabel(restored.strings()), '其他任务');
  await restored.setState({ preset: 'all' });
  assert.deepEqual(restored.getState().projects, []);
  assert.equal(restored.filterLabel(restored.strings()), '全部');

  items = [beta, inbox];
  view.refresh(false);
  assert.deepEqual(view.filter.projects, [INBOX_FILTER_KEY]);
  assert.equal(view.triggerLabelEl.textContent, 'Inbox');
  assert.ok(!view.projectListEl.children.some((chip) => chip.dataset.project === 'Alpha'));
  assert.deepEqual(view.filtered.visibleNodeIds, new Set([inbox.id]));
  items = [beta];
  view.refresh(false);
  assert.deepEqual(view.filter.projects, []);
  assert.equal(view.triggerLabelEl.textContent, 'All');
  assert.deepEqual(view.filtered.visibleNodeIds, new Set([beta.id, '__hub__/Beta']));
  await view.onClose();
});

async function openOrbitView() {
  const { doc, listeners, motion, mediaListeners } = graphViewDocument();
  const view = labelView();
  const belt = { id: '__inbox_belt__', kind: 'inbox_belt', cx: 10, cy: 15, outerRx: 140, outerRy: 95 };
  const asteroid = { id: 'asteroid', kind: 'card', clusterId: belt.id, x: 110, y: 15, r: 5 };
  const companion = { ...asteroid, id: 'companion', x: -105 };
  const project = { id: 'project', kind: 'card', clusterId: 'p', x: 0, y: 0, r: 5, status: 'in_progress' };
  const layout = { galaxies: [belt], nodes: { asteroid, companion, project }, primaryEdges: [] };
  const pending = new Map();
  let nextFrame = 0;
  let now = 100;
  const advance = (elapsed = 16) => {
    now += elapsed;
    for (const id of [...pending.keys()]) {
      const frame = pending.get(id);
      pending.delete(id);
      frame?.(now);
    }
  };
  view.raf = () => (callback) => {
    pending.set(++nextFrame, callback);
    return nextFrame;
  };
  view.caf = () => (id) => pending.delete(id);
  view.contentEl = doc.createElement();
  view.containerEl = doc.createElement();
  view.resize = () => {};
  view.refresh = () => { view.current = layout; };
  view.fitToBounds = () => view.draw();
  view.draw = () => {
    const { map, styles } = view.buildPositions();
    view.posMap = map;
    view.styleNodes = styles;
    view.startPulseLoop();
  };
  await view.onOpen();
  return { view, layout, belt, asteroid, companion, project, advance, pending, doc, listeners, motion, mediaListeners };
}

test('one ambient RAF advances the ellipse, eases on focus, and stops when motion is suppressed', async () => {
  const { view, layout, belt, asteroid, project, advance, pending, doc, listeners, motion, mediaListeners } = await openOrbitView();
  assert.equal(pending.size, 1);
  advance();
  assert.equal(view.beltAngle, 0);
  advance(100);
  approximately(view.beltAngle, 0.022 * 0.1);
  advance(5000);
  approximately(view.beltAngle, 0.022 * 0.2);

  for (const field of ['hoveredId', 'selectedId']) {
    view[field] = asteroid.id;
    advance();
    assert.ok(view.beltSpeedFactor > 0 && view.beltSpeedFactor < 1);
    for (let i = 0; i < 6; i++) advance(100);
    assert.equal(view.beltSpeedFactor, 0);
    view[field] = project.id;
    advance();
    assert.ok(view.beltSpeedFactor > 0 && view.beltSpeedFactor < 1);
    for (let i = 0; i < 6; i++) advance(100);
    assert.equal(view.beltSpeedFactor, 1);
    view[field] = null;
  }

  const rendered = rotateBeltPosition(asteroid.x, asteroid.y, belt, view.beltAngle);
  approximately(view.posMap.asteroid.x, rendered.x);
  approximately(view.posMap.asteroid.y, rendered.y);
  assert.deepEqual(view.posMap.project, { x: project.x, y: project.y, r: project.r, alpha: 1 });
  assert.equal(view.hitTest(view.width / 2 + rendered.x, view.height / 2 + rendered.y), asteroid.id);
  const beforeFilter = view.snapshotCurrentLayout();
  view.startTransition(beforeFilter, layout);
  approximately(view.transition.prev.nodes.asteroid.y, rendered.y);
  approximately(view.transition.next.nodes.asteroid.y, rendered.y);
  advance();
  assert.ok(view.beltSpeedFactor > 0 && view.beltSpeedFactor < 1);
  approximately(view.posMap.asteroid.y, rendered.y);
  view.cancelTransition();

  const angle = view.beltAngle;
  for (const [state, property, listener] of [
    [doc, 'hidden', listeners.get('visibilitychange')],
    [motion, 'matches', mediaListeners.get('change')]
  ]) {
    state[property] = true;
    listener();
    assert.equal(pending.size, 0);
    assert.equal(view.beltSpeedFactor, 0);
    advance(60_000);
    assert.equal(view.beltAngle, angle);
    state[property] = false;
    listener();
    assert.equal(pending.size, 1);
    advance();
    assert.equal(view.beltAngle, angle);
  }
  advance();
  assert.ok(view.beltAngle > angle);
  assert.ok(view.beltSpeedFactor > 0 && view.beltSpeedFactor < 1);
  await view.onClose();
  assert.equal(pending.size, 0);
  assert.equal(listeners.size, 0);
  assert.equal(mediaListeners.size, 0);
  assert.equal(view.pulseRafId, 0);
  assert.equal(view.beltLastTickMs, 0);
});

test('dragging a live asteroid pauses the orbit and eases back to the same phase', async () => {
  const { view, belt, asteroid, companion, advance } = await openOrbitView();
  view.beltAngle = 0.5;
  view.draw();
  advance();
  const { x, y } = view.posMap.asteroid;
  const pointer = { button: 0, pointerId: 1, clientX: view.width / 2 + x, clientY: view.height / 2 + y };
  view.onPointerDown(pointer);
  assert.equal(view.drag.dragNodeId, asteroid.id);
  advance();
  assert.ok(view.beltSpeedFactor > 0 && view.beltSpeedFactor < 1);
  const pausedAngle = view.beltAngle;
  const companionBeforeDrag = { ...view.posMap.companion };
  view.onPointerMove({ ...pointer, clientX: pointer.clientX + 25 });
  approximately(view.posMap.asteroid.x, x + 25);
  approximately(view.liveNodes[companion.id].x, companionBeforeDrag.x);
  approximately(view.liveNodes[companion.id].y, companionBeforeDrag.y);
  view.onPointerUp(pointer);
  for (let i = 0; i < 6; i++) advance();
  assert.ok(view.liveNodes);
  assert.equal(view.beltAngle, pausedAngle);
  const home = rotateBeltPosition(asteroid.x, asteroid.y, belt, pausedAngle);
  for (let i = 0; view.liveNodes && i < 300; i++) advance();
  assert.equal(view.liveNodes, null);
  assert.equal(view.beltAngle, pausedAngle);
  approximately(view.posMap.asteroid.x, home.x);
  approximately(view.posMap.asteroid.y, home.y);
  advance();
  assert.ok(view.beltAngle > pausedAngle);
  await view.onClose();
});

function manualGalaxyNotes() {
  return [
    note('Projects/Alpha/Alpha.md'),
    note('Projects/Alpha/ad-a.1_Parent.md'),
    note('Projects/Alpha/ad-a.1.1_Child.md'),
    note('Projects/Alpha/ad-a.1.2_Child.md'),
    note('Projects/Beta/ad-b.1_Leaf.md'),
    note('Projects/Gamma/ad-g.1_Leaf.md'),
    ...Array.from({ length: 10 }, (_, i) =>
      note('Inbox/ad-i.' + (i + 1) + '_Asteroid.md', { updated_at: NOW - i * DAY }))
  ];
}

function projectCenters(layout) {
  return Object.fromEntries(layout.galaxies.filter(({ kind }) => kind === 'project')
    .map(({ project, cx, cy }) => [project, { x: cx, y: cy }]));
}

test('manual galaxy centers keep the anchor and untouched projects fixed while re-wrapping the full belt', () => {
  const topology = buildGraphTopology(manualGalaxyNotes());
  const filtered = applyTimeFilter(topology);
  const automatic = computeLayout(topology, filtered);
  for (const projectPositions of [null, {}, { Hidden: { x: 1, y: 2 }, Alpha: { x: 9, y: Infinity } }]) {
    assert.deepEqual(computeLayout(topology, filtered, { projectPositions, anchorProject: 'Alpha' }), automatic);
  }
  const filteredGamma = applyTimeFilter(topology, { projects: ['Gamma'] });
  assert.deepEqual(computeLayout(topology, filteredGamma, { projectPositions: { Alpha: { x: 20, y: 20 } } }),
    computeLayout(topology, filteredGamma));
  const automaticCenters = projectCenters(automatic);
  const pinnedGamma = { x: 412, y: -530 };
  const partial = projectCenters(computeLayout(topology, filtered, { projectPositions: { Gamma: pinnedGamma } }));
  assert.deepEqual(partial.Gamma, pinnedGamma);
  approximately(partial.Alpha.x - partial.Beta.x, automaticCenters.Alpha.x - automaticCenters.Beta.x, 0.002);
  approximately(partial.Alpha.y - partial.Beta.y, automaticCenters.Alpha.y - automaticCenters.Beta.y, 0.002);

  const projectPositions = { Alpha: { x: 412, y: 780 }, Beta: { x: 412, y: 770 }, Gamma: pinnedGamma };
  const layout = computeLayout(topology, filtered, { projectPositions, anchorProject: 'Alpha' });
  const centers = projectCenters(layout);
  assert.deepEqual(centers.Alpha, projectPositions.Alpha);
  assert.deepEqual(centers.Gamma, projectPositions.Gamma);
  const [alpha, beta] = ['Alpha', 'Beta'].map((name) => layout.galaxies.find(({ project }) => project === name));
  const minimumGap = Math.max(28, Math.min(48, 22 + 0.12 * Math.min(alpha.radius, beta.radius))) + 0.1;
  const gap = distance(centers.Alpha, centers.Beta) - alpha.radius - beta.radius;
  assert.ok(gap >= minimumGap);
  approximately(gap, minimumGap, 0.01);
  assert.ok(centers.Beta.y < projectPositions.Beta.y);
  assertGalaxies(layout, { ordered: false, padding: 0.1 });

  const wide = Object.fromEntries(Object.entries(projectPositions).map(([name, { x, y }]) => [name, { x: y, y: x }]));
  for (const [custom, tall] of [[layout, true], [computeLayout(topology, filtered, {
    projectPositions: wide, anchorProject: 'Alpha'
  }), false]]) {
    const { bounds, nodes } = custom;
    const belt = custom.galaxies.find(({ kind }) => kind === 'inbox_belt');
    assert.equal(belt.outerRy > belt.outerRx, tall);
    assert.equal(bounds.cx, 0);
    assert.equal(bounds.cy, 0);
    assertBeltOrbit(custom, 72);
    const allNodes = Object.values(nodes);
    for (const [index, a] of allNodes.entries()) {
      for (const b of allNodes.slice(index + 1)) assert.ok(distance(a, b) >= a.r + b.r);
    }
    const k = belt.outerRy / belt.outerRx;
    let sampledRadius = 0;
    for (const node of allNodes) {
      const orbit = node.clusterId === belt.id ? Math.hypot(node.x - belt.cx, (node.y - belt.cy) / k) : 0;
      const x = orbit ? belt.cx : node.x;
      const y = orbit ? belt.cy : node.y;
      assert.ok(bounds.minX <= x - orbit - node.r + 1e-8 && bounds.maxX >= x + orbit + node.r - 1e-8);
      assert.ok(bounds.minY <= y - orbit * k - node.r + 1e-8 && bounds.maxY >= y + orbit * k + node.r - 1e-8);
      for (let i = 0; i < (orbit ? 720 : 1); i++) {
        const angle = i * TAU / 720;
        sampledRadius = Math.max(sampledRadius,
          Math.hypot(x + orbit * Math.cos(angle), y + orbit * k * Math.sin(angle)) + node.r);
      }
    }
    assert.ok(bounds.radius >= sampledRadius - 1e-8);
    approximately(bounds.radius, sampledRadius, 0.02);
  }

  const swapped = { Alpha: centers.Gamma, Beta: { x: 1500, y: 10 }, Gamma: centers.Alpha };
  assert.deepEqual(projectCenters(computeLayout(topology, filtered, { projectPositions: swapped })), swapped);
});

test('crowded manual centers separate without recentering a distant galaxy or displacing the anchor', () => {
  const names = Array.from({ length: 20 }, (_, i) => 'Project ' + i);
  const topology = buildGraphTopology(names.map((name, i) => note('Projects/' + name + '/ad-p.' + i + '_Leaf.md')));
  const anchorProject = names[12];
  const far = names.at(-1);
  const projectPositions = Object.fromEntries(names.map((name) => [name, { x: 230, y: -450 }]));
  projectPositions[far] = { x: 1590, y: -690 };
  const layout = computeLayout(topology, applyTimeFilter(topology), { projectPositions, anchorProject });
  const centers = projectCenters(layout);
  assert.deepEqual(centers[far], projectPositions[far]);
  assert.deepEqual(centers[anchorProject], projectPositions[anchorProject]);
  assertGeometry(layout);
  assertGalaxies(layout, { ordered: false, padding: 0.1 });
});

async function openManualGalaxyView(plugin, items) {
  const { doc } = graphViewDocument();
  const GraphView = createGraphViewClass({ ItemView: class {} });
  const view = new GraphView({}, plugin);
  const pending = new Map();
  let nextFrame = 0;
  let now = 100;
  view.raf = () => (callback) => {
    pending.set(++nextFrame, callback);
    return nextFrame;
  };
  view.caf = () => (id) => pending.delete(id);
  const advance = (elapsed = 16) => {
    now += elapsed;
    for (const id of [...pending.keys()]) {
      const frame = pending.get(id);
      pending.delete(id);
      frame?.(now);
    }
  };
  view.contentEl = doc.createElement();
  view.containerEl = doc.createElement();
  view.collectItems = () => items;
  view.resize = () => {};
  view.width = 600;
  view.height = 450;
  view.draw = () => {
    const { map, styles } = view.buildPositions();
    view.posMap = map;
    view.styleNodes = styles;
    view.startPulseLoop();
  };
  const fits = [];
  const fit = view.fitToBounds.bind(view);
  view.fitToBounds = (bounds, animate) => {
    fits.push([bounds, animate]);
    fit(bounds, false);
  };
  await view.onOpen();
  return { view, advance, fits };
}

function pointerAt(view, id) {
  const { x, y } = view.posMap[id];
  return {
    button: 0, pointerId: 1,
    clientX: view.width / 2 + (x - view.camera.x) * view.camera.zoom,
    clientY: view.height / 2 + (y - view.camera.y) * view.camera.zoom
  };
}

test('hub drags move the whole galaxy, pause and re-wrap the belt, and persist and reset global positions', async () => {
  const saves = [];
  const plugin = { lang: 'en', settings: {}, saveData: (settings) => saves.push(structuredClone(settings)) };
  const items = manualGalaxyNotes();
  const { view, advance, fits } = await openManualGalaxyView(plugin, items);
  const automatic = view.current;
  assert.equal(view.popoverEl.children.at(-1), view.resetRowEl);
  assert.equal(view.resetRowEl.children[0].textContent, 'Reset layout');
  assert.equal(view.resetRowEl.hidden, true);

  const hubId = items[0].id;
  const pointer = pointerAt(view, hubId);
  const opened = [];
  view.openNote = (node) => opened.push(node.id);
  view.onPointerDown(pointer);
  view.onPointerMove({ ...pointer, clientX: pointer.clientX + 4 });
  assert.equal(view.drag.mode, null);
  view.onPointerUp(pointer);
  assert.equal(view.selectedId, null);
  assert.deepEqual(opened, [hubId]);
  assert.equal(saves.length, 0);

  const beltBefore = view.inboxBelt();
  const cameraBefore = { ...view.camera };
  advance();
  const before = view.posMap;
  const { Alpha, Beta, Gamma } = projectCenters(automatic);
  const dx = Beta.x + 110.4 - Alpha.x;
  const dy = Beta.y + 0.7 - Alpha.y;
  const drop = { ...pointer, clientX: pointer.clientX + dx * view.camera.zoom, clientY: pointer.clientY + dy * view.camera.zoom };
  view.onPointerDown(pointer);
  view.onPointerMove(drop);
  assert.equal(view.drag.mode, 'galaxy');
  assert.equal(view.galaxyDragOffset.clusterId, hubId);
  approximately(view.galaxyDragOffset.dx, dx);
  approximately(view.galaxyDragOffset.dy, dy);
  assert.equal(view.liveNodes, null);
  for (const node of Object.values(automatic.nodes)) {
    if (node.clusterId === hubId) {
      approximately(view.posMap[node.id].x, before[node.id].x + dx);
      approximately(view.posMap[node.id].y, before[node.id].y + dy);
    } else if (node.kind === 'project_hub') {
      assert.deepEqual(view.posMap[node.id], before[node.id]);
    }
  }
  const glowCenters = [];
  const ctx = {
    createRadialGradient: (x, y) => { glowCenters.push({ x, y }); return { addColorStop() {} }; },
    save() {}, restore() {}, translate() {}, scale() {}, beginPath() {}, arc() {}, fill() {}, setLineDash() {}
  };
  view.drawGalaxies(ctx, {});
  assert.ok(glowCenters.some(({ x, y }) => x === view.posMap[hubId].x && y === view.posMap[hubId].y));
  glowCenters.length = 0;
  view.drawSubGalaxies(ctx, view.posMap, {}, 2 * view.baseFitZoom);
  const branch = view.posMap[items[1].id];
  assert.deepEqual(glowCenters, [{ x: branch.x, y: branch.y }]);
  advance(100);
  assert.ok(view.beltSpeedFactor > 0 && view.beltSpeedFactor < 1);
  for (let i = 0; i < 10; i++) advance(100);
  assert.equal(view.beltSpeedFactor, 0);
  const phase = view.beltAngle;
  advance(100);
  assert.equal(view.beltAngle, phase);

  plugin.settings.graphProjectPositions = { Hidden: { x: -80, y: 40 }, Invalid: { x: '3', y: 4 } };
  const draggedFrame = view.posMap;
  view.onPointerUp(drop);
  assert.deepEqual(opened, [hubId]);
  assert.equal(view.galaxyDragOffset, null);
  const resolved = projectCenters(view.current);
  assert.deepEqual(resolved.Alpha, { x: Math.round((Alpha.x + dx) * 10) / 10, y: Math.round((Alpha.y + dy) * 10) / 10 });
  assert.notDeepEqual(resolved.Beta, Beta);
  assert.deepEqual(resolved.Gamma, Gamma);
  assert.deepEqual(view.transition.prev.nodes[hubId].x, draggedFrame[hubId].x);
  assert.deepEqual(view.transition.prev.nodes[items[1].id].y, draggedFrame[items[1].id].y);
  assert.deepEqual(view.renderedInboxBelt(), { ...view.inboxBelt(), cx: beltBefore.cx, cy: beltBefore.cy,
    innerRx: beltBefore.innerRx, innerRy: beltBefore.innerRy, outerRx: beltBefore.outerRx, outerRy: beltBefore.outerRy });
  view.transition.t = 0.5;
  approximately(view.renderedInboxBelt().cx, (beltBefore.cx + view.inboxBelt().cx) / 2);
  approximately(view.renderedInboxBelt().innerRy, (beltBefore.innerRy + view.inboxBelt().innerRy) / 2);
  assert.deepEqual(view.camera, cameraBefore);
  assert.equal(fits.length, 1);
  assert.equal(view.resetRowEl.hidden, false);
  assert.deepEqual(plugin.settings.graphProjectPositions, { ...resolved, Hidden: { x: -80, y: 40 } });
  assert.deepEqual(saves, [plugin.settings]);
  await view.onClose();

  const reloadedPlugin = { ...plugin, settings: structuredClone(saves[0]) };
  const { view: fresh, fits: freshFits } = await openManualGalaxyView(reloadedPlugin, items);
  assert.deepEqual(projectCenters(fresh.current), resolved);
  assert.equal(fresh.resetRowEl.hidden, false);
  const virtualHub = pointerAt(fresh, '__hub__/Beta');
  fresh.onPointerDown(virtualHub);
  fresh.onPointerMove({ ...virtualHub, clientY: virtualHub.clientY + 20 });
  assert.equal(fresh.drag.mode, 'galaxy');
  fresh.onPointerUp({ ...virtualHub, type: 'pointercancel' });
  assert.equal(fresh.galaxyDragOffset, null);
  assert.equal(saves.length, 1);
  fresh.resetRowEl.children[0].click();
  assert.deepEqual(projectCenters(fresh.current), projectCenters(automatic));
  assert.equal(fresh.resetRowEl.hidden, true);
  assert.equal(Object.hasOwn(reloadedPlugin.settings, 'graphProjectPositions'), false);
  assert.deepEqual(saves[1], {});
  assert.deepEqual(freshFits.at(-1), [fresh.current.bounds, true]);
  fresh.cancelTransition();
  fresh.draw();
  delete reloadedPlugin.saveData;
  const resetBeta = pointerAt(fresh, '__hub__/Beta');
  const shiftedBeta = { ...resetBeta, clientX: resetBeta.clientX + 100 * fresh.camera.zoom };
  fresh.onPointerDown(resetBeta);
  fresh.onPointerMove(shiftedBeta);
  fresh.onPointerUp(shiftedBeta);
  assert.equal(reloadedPlugin.settings.graphProjectPositions.Beta.x, Math.round((Beta.x + 100) * 10) / 10);
  await fresh.onClose();
});

test('an ordinary project card still uses node physics and springs back without saving project positions', async () => {
  const card = note('Projects/Alpha/ad-a.1_Leaf.md');
  const plugin = { lang: 'en', settings: {} };
  const { view, advance } = await openManualGalaxyView(plugin, [card]);
  const original = { ...view.posMap[card.id] };
  const pointer = pointerAt(view, card.id);
  const moved = { ...pointer, clientX: pointer.clientX + 120 };
  view.onPointerDown(pointer);
  view.onPointerMove(moved);
  assert.equal(view.drag.mode, 'node');
  assert.equal(view.pinnedId, card.id);
  assert.equal(view.galaxyDragOffset, null);
  const displacement = distance(view.posMap[card.id], original);
  assert.ok(displacement > 20);
  view.onPointerUp(moved);
  for (let i = 0; i < 180; i++) advance();
  assert.equal(view.pinnedId, null);
  assert.ok(distance(view.posMap[card.id], original) < displacement / 10);
  assert.deepEqual(plugin.settings, {});
  assert.equal(view.resetRowEl.hidden, true);
  await view.onClose();
});

function labelView() {
  const GraphView = createGraphViewClass({ ItemView: class {} });
  const view = new GraphView({}, { lang: 'en' });
  view.width = 500;
  view.height = 300;
  view.baseFitZoom = 1;
  return view;
}

test('the Inbox belt paints a delicate dashed orbit behind project glows', () => {
  const view = labelView();
  view.current = {
    galaxies: [
      { kind: 'project', cx: 1, cy: 2, radius: 40, color: '#876543' },
      { kind: 'inbox_belt', cx: 14, cy: 12, innerRx: 80, outerRx: 140, outerRy: 100, color: INBOX_COLOR }
    ]
  };
  const calls = [];
  const ctx = {
    save() { calls.push(['save']); },
    ellipse(...args) { calls.push(['ellipse', ...args]); },
    createRadialGradient(...args) {
      calls.push(['gradient', ...args]);
      return { addColorStop: (...stop) => calls.push(['stop', ...stop]) };
    },
    setLineDash(dash) { calls.push(['dash', ...dash]); },
    beginPath() {},
    stroke() { calls.push(['stroke']); },
    arc(...args) { calls.push(['arc', ...args]); },
    fill() { calls.push(['fill']); },
    restore() { calls.push(['restore']); }
  };
  for (const dark of [true, false]) {
    calls.length = 0;
    view.drawGalaxies(ctx, { dark, muted: '#99aac2', accent: '#a3bde6' });
    assert.deepEqual(calls.slice(0, 5), [
      ['save'],
      ['dash', 3, 7],
      ['ellipse', 14, 12, 110, 100 * (80 / 140 + 1) * 0.5, 0, 0, TAU],
      ['stroke'],
      ['restore']
    ]);
    if (dark) assert.ok(calls.some(([op, x, y]) => op === 'gradient' && x === 1 && y === 2));
  }
});

function card(id, depth, weight, extras = {}) {
  return { kind: 'card', id, depth, weight, label: id, r: 2.5, ...extras };
}

test('label fonts, priorities, and fades follow the StarTree depth tiers', () => {
  const view = labelView();
  const hub = { id: 'hub', kind: 'project_hub', depth: 0, weight: 15 };
  const parent = card('parent', 1, 8);
  const peer = card('peer', 1, 2);
  const deeper = card('deeper', 2, 9);
  const leaf = card('leaf', 3, 1);
  const inbox = card('inbox', 1, 1, { isInbox: true });
  assert.deepEqual(view.labelFont(hub), { size: 13.45, weight: '500', brightness: 0.93 });
  assert.equal(view.labelFont({ ...hub, kind: 'dashboard', weight: 9999 }).size, 14.45);
  assert.deepEqual(view.labelFont(parent), { size: 11.2, weight: '500', brightness: 0.90 });
  assert.deepEqual(view.labelFont(deeper), { size: 10.4, weight: '400', brightness: 0.84 });
  assert.deepEqual(view.labelFont(leaf), { size: 10, weight: '400', brightness: 0.78 });
  assert.deepEqual([hub, parent, peer, deeper, leaf, inbox].map((node) => view.labelPriority(node)),
    [1015, 608, 202, 209, 1, 1]);
  assert.equal(view.labelAlpha(hub, 0.35, 15), 0.45390625 < 0.5 ? view.labelAlpha(hub, 0.35, 15) : 0);
  // Small projects remain legible at the default fitted zoom.
  assert.equal(view.labelAlpha({ ...hub, weight: 1 }, 1, 512), 1);
  const density = 0.96;
  for (const [node, min, mid, max] of [
    [parent, 1.24 / density, 1.395 / density, 1.55 / density],
    [peer, 1.80 / density, 2.0 / density, 2.20 / density],
    [deeper, 1.80 / density, 2.0 / density, 2.20 / density],
    [leaf, 2.35 / density, 2.55 / density, 2.75 / density],
    [inbox, 2.35 / density, 2.55 / density, 2.75 / density]
  ]) {
    approximately(view.labelAlpha(node, min), 0, 1e-6);
    approximately(view.labelAlpha(node, mid), 0.5, 1e-6);
    approximately(view.labelAlpha(node, max), 1, 1e-6);
  }
});

test('focus boosts only active labels, their ancestors, and their direct children in range', () => {
  const view = labelView();
  const hub = { id: 'hub', kind: 'project_hub', weight: 60 };
  const ancestor = card('ancestor', 1, 6);
  const hovered = card('hovered', 2, 5);
  const child = card('child', 3, 3);
  const grandchild = card('grandchild', 4, 1);
  const lateral = card('lateral', 4, 1);
  const selected = card('selected', 2, 1);
  const unrelated = card('unrelated', 4, 1);
  view.current = {
    nodes: Object.fromEntries([hub, ancestor, hovered, child, grandchild, lateral, selected, unrelated].map((n) => [n.id, n])),
    primaryEdges: [['hub', 'ancestor'], ['ancestor', 'hovered'], ['hovered', 'child'], ['child', 'grandchild']]
      .map(([source, target]) => ({ source, target })),
    lateralEdges: [{ source: 'hovered', target: 'lateral' }]
  };
  view.hoveredId = 'hovered';
  view.selectedId = 'selected';
  view.focusSet = view.focusSetFor();
  assert.deepEqual(view.focusAncestors, new Set(['ancestor', 'hub']));
  assert.deepEqual(view.focusDirectChildren, new Set(['child']));
  assert.equal(view.labelAlpha(hovered, 1), 1);
  assert.equal(view.labelAlpha(selected, 1), 1);
  assert.equal(view.labelPriority(hovered), 1e9);
  assert.equal(view.labelPriority(selected), 9e8);
  assert.equal(view.labelAlpha(ancestor, 1), 0.92);
  assert.equal(view.labelAlpha(hub, 0.35), 0.92);
  assert.equal(view.labelPriority(ancestor), 500006);
  assert.equal(view.labelAlpha(child, 1.149), 0);
  assert.equal(view.labelPriority(child, 1.149), 3);
  assert.equal(view.labelAlpha(child, 1.15), 0.85);
  assert.equal(view.labelPriority(child, 1.15), 200003);
  approximately(view.labelAlpha(grandchild, 2.55 / 0.96), 0.5, 1e-6);
  approximately(view.labelAlpha(lateral, 2.55 / 0.96), 0.5, 1e-6);
  assert.equal(view.labelPriority(grandchild, 3.2), 1);
  approximately(view.labelAlpha(unrelated, 2.55 / 0.96), 0.18, 1e-6);
  approximately(view.labelAlpha(unrelated, 3.2), 0.36, 1e-6);
  view.hoveredId = null;
  view.selectedId = null;
  assert.equal(view.focusSetFor(), null);
  assert.equal(view.focusAncestors.size + view.focusDirectChildren.size, 0);
});

function paintLabels(view, nodes, positions, dark = true) {
  const labels = [];
  const pills = [];
  const ctx = {
    measureText(text) { return { width: [...text].length * 5 }; },
    fillText(text, x, y) { labels.push({ text, x, y, font: this.font, alpha: this.globalAlpha }); },
    save() {},
    restore() {},
    beginPath() {},
    roundRect(...rect) { this.rect = rect; },
    fill() { pills.push({ rect: this.rect, color: this.fillStyle }); }
  };
  const styles = Object.fromEntries(nodes.map((node) => [node.id, node]));
  const theme = { bg: '#202020', dark, text: '#eee', muted: '#aaa', font: 'sans-serif' };
  view.drawLabels(ctx, positions, styles, theme, view.focusSet, 1);
  return { labels, pills };
}

test('labels flip above prominent circles and keep clearance from other labels', () => {
  const view = labelView();
  view.baseFitZoom = 0.25;
  const root = card('root', 1, 2, { label: 'Ordinary' });
  const below = card('below', 2, 1, { label: '' });
  const above = card('above', 2, 1, { label: '' });
  const positions = { root: { x: 0, y: 0 }, below: { x: 18, y: 14, r: 5.5 } };
  const flipped = paintLabels(view, [root, below], positions);
  assert.equal(flipped.labels.length, 1);
  approximately(flipped.labels[0].y, 150 - 11 - 10.4);
  assert.deepEqual(flipped.pills, []);
  positions.above = { x: 18, y: -14, r: 6 };
  assert.deepEqual(paintLabels(view, [root, below, above], positions).labels, []);
  delete positions.above;
  positions.below.r = 2.0;
  assert.equal(paintLabels(view, [root, below], positions).labels[0].y, 161);
  view.selectedId = 'below';
  approximately(paintLabels(view, [root, below], positions).labels[0].y, flipped.labels[0].y);

  view.selectedId = null;
  const parent = card('parent', 1, 3, { label: 'Parent' });
  const deep = card('deep', 2, 1000, { label: 'Deep' });
  const pair = { parent: { x: 0, y: 0 }, deep: { x: 30, y: 0 } };
  assert.deepEqual(paintLabels(view, [deep, parent], pair).labels.map((label) => label.text), ['Parent']);
  pair.deep.x = 34;
  assert.deepEqual(paintLabels(view, [deep, parent], pair).labels.map((label) => label.text), ['Parent', 'Deep']);
  pair.deep = { x: 0, y: 14.1 };
  assert.deepEqual(paintLabels(view, [deep, parent], pair).labels.map((label) => label.text), ['Parent']);
  pair.deep.y = 16.5;
  assert.deepEqual(paintLabels(view, [deep, parent], pair).labels.map((label) => label.text), ['Parent', 'Deep']);

  // Small leaf satellites orbiting a hub or Level-1 parent must never cull their larger host label.
  const bigHub = { id: 'big', kind: 'project_hub', depth: 0, weight: 60, label: 'BigProject', r: 24 };
  const satBelow = card('sat-b', 1, 1, { label: '', r: 6.5 });
  const satAbove = card('sat-a', 1, 1, { label: '', r: 6.5 });
  const satPos = {
    big: { x: 0, y: 0, r: 24 },
    'sat-b': { x: 0, y: 38, r: 6.5 },
    'sat-a': { x: 0, y: -38, r: 6.5 }
  };
  assert.deepEqual(paintLabels(view, [bigHub, satBelow, satAbove], satPos).labels.map((label) => label.text), ['BigProject']);
});

test('card labels use codes while active StarTree cards avoid rectangular pill boxes', () => {
  const view = labelView();
  view.baseFitZoom = 0.25;
  const heading = 'abcdef研究方向测量';
  const text = 'ad-a.1 ' + heading;
  const parent = card('parent', 1, 3, { code: 'ad-a.1', label: text });
  const selected = card('selected', 2, 1, { label: 'Selected' });
  const below = card('below', 1, 8, { label: 'Overlap' });
  const positions = { parent: { x: 0, y: 0 }, selected: { x: 140, y: 0 }, below: { x: 132, y: 0 } };
  const ordinary = paintLabels(view, [parent], positions);
  assert.deepEqual(ordinary.labels.map((label) => label.text), ['ad-a.1']);
  assert.deepEqual(ordinary.pills, []);

  view.hoveredId = 'parent';
  view.selectedId = 'selected';
  const dark = paintLabels(view, [below, selected, parent], positions);
  assert.ok(dark.labels.some((label) => label.text === 'Selected'));
  assert.ok(dark.labels.some((label) => label.text === 'ad-a.1'));
  assert.equal(dark.pills.length, 0);
});

test('the telescope shares raw atlas coordinates and reserves full light for direct relationships', () => {
  const hub = note('Projects/Alpha/Alpha.md');
  const root = note('Projects/Alpha/ad-a.1_Root.md');
  const parent = note('Projects/Alpha/ad-a.1.2_Parent.md');
  const focus = note('Projects/Alpha/ad-a.1.2.3_Focus.md', {
    depends_on: ['dependency', '[[./Projects/Beta/ad-b.1_Dependency#note|dup]]'],
    derived_from: 'derived-task', status: 'running'
  });
  const dep = note('Projects/Beta/ad-b.1_Dependency.md', { aliases: ['dependency'], task_id: 'dependency-id' });
  const derived = note('Projects/Beta/ad-b.2_Source.md', { task_id: 'derived-task' });
  const related = note('Projects/Beta/Related.md', { related: '[[ad-a.1.2.3]]' });
  const sibling = note('Projects/Alpha/ad-a.1.2.4_Sibling.md');
  const child = note('Projects/Alpha/ad-a.1.2.3.1_Child.md');
  const grandchild = note('Projects/Alpha/ad-a.1.2.3.1.1_Grandchild.md');
  const topology = buildGraphTopology([hub, root, parent, focus, dep, derived, related, sibling, child, grandchild]);
  const projectPositions = { Alpha: { x: 100, y: 88 }, Beta: { x: 1800, y: -1200 } };
  const scene = buildLocalScene(topology, projectPositions);
  assert.deepEqual(scene, computeLayout(topology, applyTimeFilter(topology), { projectPositions }));
  const layout = computeLocalLayout(topology, focus.id, { scene });
  assert.equal(layout.kind, 'lineage');
  assert.equal(layout.focusId, focus.id);
  for (const { id } of [hub, root, parent, focus, dep, derived, sibling, child, grandchild]) {
    assert.deepEqual([layout.nodes[id].x, layout.nodes[id].y, layout.nodes[id].r],
      [scene.nodes[id].x, scene.nodes[id].y, scene.nodes[id].r]);
  }
  assert.ok([hub, root, parent, focus, child, dep, derived].every(({ id }) => layout.nodes[id].spotlight));
  assert.ok([sibling, grandchild].every(({ id }) => !layout.nodes[id].spotlight));
  assert.equal(layout.nodes[related.id], undefined);
  assert.equal(layout.nodes['__hub__/Beta'], undefined);
  assert.deepEqual(layout.lateralEdges, [
    { source: focus.id, target: dep.id, relation: 'depends_on' },
    { source: focus.id, target: derived.id, relation: 'derived_from' }
  ]);
  assert.equal(layout.rows.find(({ id }) => id === dep.id).taskId, 'dependency-id');
  assert.ok(layout.rows.some(({ id }) => id === parent.id));
  assert.ok(!layout.rows.some(({ id }) => id === grandchild.id || id === sibling.id));
  assert.equal(layout.galaxies[0], scene.galaxies.find(({ hubId }) => hubId === hub.id));
  assert.ok(layout.frameBounds.maxX < scene.nodes[dep.id].x);
});

test('leaf cards share their parent cluster, glide between siblings and sort a flat relationship list', () => {
  const hub = note('Projects/Alpha/Alpha.md');
  const parent = note('Projects/Alpha/ad-a.1_Parent.md');
  const focus = note('Projects/Alpha/ad-a.1.1_Leaf.md', { status: 'closed' });
  const closed = note('Projects/Alpha/ad-a.1.2_Closed.md', { status: 'closed', review_status: 'pending' });
  const active = note('Projects/Alpha/ad-a.1.3_Active.md', { status: 'async', depends_on: closed.id });
  const review = note('Projects/Alpha/ad-a.1.4_Review.md', { status: 'completed', review_status: 'pending' });
  const other = note('Projects/Alpha/ad-a.2_Other.md');
  const topology = buildGraphTopology([hub, parent, focus, closed, active, review, other], { showHistory: true });
  const scene = buildLocalScene(topology);
  const layout = computeLocalLayout(topology, focus.id, { scene });
  assert.ok([hub, parent, focus, closed, active, review].every(({ id }) => layout.nodes[id].spotlight));
  assert.equal(layout.nodes[other.id].spotlight, false);
  const rows = layout.rows.map(({ id }) => id);
  assert.deepEqual(rows.slice(0, 2), [active.id, review.id]);
  assert.equal(rows.at(-1), closed.id);
  assert.equal(new Set(rows).size, rows.length);
  assert.ok(!rows.includes(focus.id) && !rows.includes(other.id));
  assert.ok(layout.anchorIds.includes(parent.id) && layout.anchorIds.includes(focus.id));
  assert.ok(layout.anchorIds.length <= 5);
  const edge = layout.lateralEdges[0];
  assert.equal(localEdgeVisible(edge, focus.id, null), false);
  assert.equal(localEdgeVisible(edge, focus.id, active.id), true);
  assert.equal(localEdgeVisible(edge, active.id, null), true);
  const sibling = computeLocalLayout(topology, active.id, { scene });
  const from = fitLocalCamera(layout, 300, 300);
  const target = fitLocalCamera(sibling, 300, 300);
  assert.notDeepEqual(from, target);
  const View = createLocalGraphViewClass({ ItemView: class {} });
  const view = new View(null, { UI: { zh: { localGraph: {} } } });
  Object.assign(view, { layout: sibling, transition: { previous: layout, from, target, started: 0 } });
  const halfway = view.frameAt(145);
  approximately(view.camera.x, (from.x + target.x) / 2);
  approximately(view.camera.y, (from.y + target.y) / 2);
  assert.deepEqual([halfway.nodes[focus.id].x, halfway.nodes[focus.id].y], [scene.nodes[focus.id].x, scene.nodes[focus.id].y]);
  assert.equal(halfway.nodes[other.id].depthAlpha, LOCAL_CONTEXT_ALPHA);
  assert.equal(view.frameAt(290), sibling);
  assert.deepEqual(view.camera, target);
});

test('project and dashboard use atlas subsets and an empty Hub uses the global explicit-Hub path', () => {
  const hub = note('Projects/Alpha/Alpha.md');
  const emptyHub = note('Projects/Empty/Empty.md');
  const root = note('Projects/Alpha/ad-a.1_Root.md', { parent: 'Dashboard' });
  const child = note('Projects/Alpha/ad-a.1.2_Child.md');
  const beta = note('Projects/Beta/ad-b.1_Foreign.md');
  const inbox = note('Inbox/ad-in.1_Root.md');
  const dashboard = note('Dashboard.md');
  const topology = buildGraphTopology([hub, emptyHub, root, child, beta, inbox, dashboard]);
  const scene = buildLocalScene(topology);
  const project = computeLocalLayout(topology, hub.id, { scene });
  assert.equal(project.kind, 'project');
  assert.deepEqual(new Set(Object.keys(project.nodes)), new Set([hub.id, root.id, child.id]));
  assert.ok(Object.values(project.nodes).every(({ spotlight }) => spotlight));
  assert.equal(project.nodes[child.id].x, scene.nodes[child.id].x);
  assert.deepEqual(project.rows.map(({ id, size }) => [id, size]), [[root.id, 2]]);
  const empty = computeLocalLayout(topology, emptyHub.id, { scene });
  assert.deepEqual(Object.keys(empty.nodes), [emptyHub.id]);
  for (const path of ['Dashboard.md', '工作台.md']) {
    const mini = computeLocalLayout(topology, path, { scene });
    assert.equal(mini.kind, 'activity');
    assert.equal(mini.focusId, null);
    assert.ok(!mini.nodes[inbox.id] && !mini.nodes[dashboard.id]);
    assert.deepEqual(Object.values(mini.nodes).filter(({ label }) => label).map(({ label }) => label).sort(), ['Alpha', 'Beta']);
    assert.deepEqual(mini.rows, []);
    assert.deepEqual(mini.lateralEdges, []);
    for (const { id, x, y, r } of Object.values(mini.nodes)) {
      assert.deepEqual([x, y, r], [scene.nodes[id].x, scene.nodes[id].y, scene.nodes[id].r]);
    }
  }
  assert.equal(computeLocalLayout(buildGraphTopology([]), 'Dashboard.md').frameBounds, null);
});

test('ordinary notes show only deduplicated 1-hop references using known atlas positions', () => {
  const focus = note('Notes/Plain.md');
  const incoming = note('Notes/Incoming.md');
  const outgoing = note('Projects/Alpha/ad-a.1_Outgoing.md');
  const twoHops = note('Notes/Two hops.md');
  const topology = buildGraphTopology([focus, incoming, outgoing, twoHops]);
  const scene = buildLocalScene(topology);
  const layout = computeLocalLayout(topology, focus.id, { scene,
    resolvedLinks: {
      [focus.id]: { [outgoing.id]: 2, [focus.id]: 1 },
      [incoming.id]: { [focus.id]: 1, [twoHops.id]: 1 },
      [outgoing.id]: { [focus.id]: 1, [twoHops.id]: 1 },
      [twoHops.id]: { [outgoing.id]: 1 }
    }
  });
  assert.equal(layout.kind, 'note');
  assert.deepEqual(new Set(Object.keys(layout.nodes)), new Set([focus.id, incoming.id, outgoing.id]));
  assert.deepEqual(layout.referenceEdges, [
    { source: focus.id, target: outgoing.id, relation: 'reference' },
    { source: incoming.id, target: focus.id, relation: 'reference' }
  ]);
  assert.deepEqual(layout.primaryEdges, []);
  assert.deepEqual(layout.lateralEdges, []);
  assert.deepEqual(new Set(layout.rows.map(({ id }) => id)), new Set([incoming.id, outgoing.id]));
  assert.equal(layout.nodes[incoming.id].x, scene.nodes[incoming.id].x);
  assert.equal(layout.nodes[outgoing.id].y, scene.nodes[outgoing.id].y);
  assert.equal(computeLocalLayout(topology, 'Notes/Unindexed.md').kind, 'note');
  assert.equal(computeLocalLayout(topology, null).kind, 'empty');
});

test('telescope zoom is bounded and star sizes follow atlas radii without inflating the overview', () => {
  const layout = { frameBounds: { minX: -4, maxX: 4, minY: -6, maxY: 6 }, nodes: {} };
  assert.equal(fitLocalCamera(layout, 300, 300).zoom, 1.45);
  Object.assign(layout.frameBounds, { minX: -400000, maxX: 400000, minY: -600000, maxY: 600000 });
  assert.equal(fitLocalCamera(layout, 300, 300).zoom, LOCAL_MIN_ZOOM);
  assert.ok(localScreenRadius({ r: 8 }, 1, false, false) > localScreenRadius({ r: 3 }, 1, false, false));
  assert.ok(localScreenRadius({ r: 5 }, 50, true, false) <= 7.4);
  assert.ok(localScreenRadius({ r: 10 }, 50, false, false) <= 11);
  assert.ok(localScreenRadius({ r: 3 }, 0.05, false, true) < 1);
  assert.ok(localScreenRadius({ r: 5 }, 50, false, true) <= 2.35);
});

test('the telescope labels only selected anchors plus hover and preserves a 16px safe inset', () => {
  const ctx = { measureText: (text) => ({
    width: text.length * 6, actualBoundingBoxRight: text.length * 6, actualBoundingBoxAscent: 9, actualBoundingBoxDescent: 2
  }) };
  const star = (id, sx, sy, kind = 'card') => ({
    node: { id, kind, code: kind === 'card' ? id : '', label: kind === 'card' ? id + ' 测试标题' : 'Alpha' },
    sx, sy, rPx: 3, opacity: 1, focal: id === 'ad-a.1.1'
  });
  const points = [
    star('hub', 110, 40, 'project_hub'), star('ad-a.1', 60, 90), star('ad-a.1.1', 140, 135),
    star('ad-a.1.2', 2, 150), star('ad-a.1.3', 290, 170), star('ad-a.2', 160, 240), star('ad-a.3', 70, 230)
  ];
  points[4].hovered = true;
  const positions = Object.fromEntries(points.map((point) => [point.node.id, point]));
  const avoid = [{ left: 0, right: 300, top: 264, bottom: 293 }, { left: 204, right: 292, top: 8, bottom: 32 }];
  const labels = layoutLocalLabels(ctx, positions, {
    width: 300, height: 300, avoid, hoveredId: 'ad-a.1.3', anchorIds: ['ad-a.1.1', 'ad-a.1', 'hub']
  }, 'sans-serif');
  assert.equal(labels.length, 4);
  assert.deepEqual(labels.map(({ point }) => point.node.id), ['ad-a.1.3', 'ad-a.1.1', 'ad-a.1', 'hub']);
  for (const [i, rect] of labels.entries()) {
    assert.ok(rect.left >= 16 && rect.right <= 284 && rect.top >= 16 && rect.bottom <= 284);
    for (const other of [...avoid, ...labels.slice(i + 1)]) {
      assert.ok(rect.right <= other.left || rect.left >= other.right || rect.bottom <= other.top || rect.top >= other.bottom);
    }
  }
  const overview = layoutLocalLabels(ctx, positions, { width: 300, height: 300, avoid, overview: true }, 'sans-serif');
  assert.deepEqual(overview.map(({ text }) => text), ['Alpha']);
});

test('global focus selects the project, widens a blocking time filter and focuses cards and empty hubs', async () => {
  const hub = note('Projects/Alpha/Alpha.md');
  const empty = note('Projects/Empty/Empty.md');
  const target = note('Projects/Alpha/ad-a.1_Root.md', { updated_at: Date.UTC(2015, 0, 1) });
  const other = note('Projects/Beta/ad-b.1_Other.md');
  const { view } = await openManualGalaxyView({ lang: 'en', settings: {} }, [hub, empty, target, other]);
  view.reducedMotion = () => true;
  view.filter.preset = '24h';
  assert.equal(view.focusNode('ad-a.1', 'Alpha'), true);
  assert.deepEqual(view.getState().projects, ['Alpha']);
  assert.equal(view.getState().preset, 'all');
  assert.equal(view.selectedId, target.id);
  assert.equal(view.camera.x, view.current.nodes[target.id].x);
  assert.equal(view.camera.y, view.current.nodes[target.id].y);
  assert.equal(view.current.nodes[other.id], undefined);
  assert.equal(view.focusNode(undefined, 'Empty'), true);
  assert.equal(view.selectedId, empty.id);
  assert.deepEqual(Object.keys(view.current.nodes), [empty.id]);
  assert.equal(view.focusNode('missing', 'missing'), false);
  await view.onClose();
});

test('global pure clicks open Markdown directly, keep external focus until blank click and suppress drag and cancel', async () => {
  const hub = note('Projects/Alpha/Alpha.md');
  const child = note('Projects/Alpha/ad-a.1_Root.md');
  const other = note('Projects/Beta/ad-b.1_Root.md');
  const { view } = await openManualGalaxyView({ lang: 'en', settings: {} }, [hub, child, other]);
  const opened = [];
  view.openNote = (node, newTab) => opened.push([node.id, newTab]);
  const click = (event) => {
    view.onPointerDown(event);
    view.onPointerUp(event);
  };
  view.selectedId = hub.id;
  const pointer = pointerAt(view, child.id);
  click({ ...pointer, timeStamp: 100 });
  click({ ...pointer, timeStamp: 200 });
  click({ ...pointer, timeStamp: 265, ctrlKey: true });
  assert.deepEqual(opened, [[child.id, false], [child.id, true]]);
  assert.equal(view.selectedId, hub.id);
  assert.equal(view.handlers.dblclick, undefined);
  click({ ...pointerAt(view, '__hub__/Beta'), timeStamp: 700 });
  view.onPointerDown(pointer);
  view.onPointerUp({ ...pointer, type: 'pointercancel' });
  view.onPointerDown(pointer);
  view.onPointerMove({ ...pointer, clientX: pointer.clientX + 9 });
  assert.equal(view.drag.mode, 'node');
  view.onPointerUp({ ...pointer, clientX: pointer.clientX + 9 });
  const start = { ...pointer, clientX: -30, clientY: -30 };
  view.onPointerDown(start);
  view.onPointerMove({ ...start, clientX: start.clientX + 30 });
  view.onPointerUp({ ...start, clientX: start.clientX + 30 });
  assert.equal(view.selectedId, hub.id);
  click(start);
  assert.equal(view.selectedId, null);
  assert.equal(opened.length, 2);
  await view.onClose();
});

test('sidebar gives small projects room and reserves space for the caption', () => {
  const layout = { kind: 'project', frameBounds: { minX: -40, maxX: 40, minY: -40, maxY: 40 }, nodes: {} };
  const View = createLocalGraphViewClass({ ItemView: class {}, layoutEngine: { fitLocalCamera } });
  const view = new View(null, { UI: { zh: { localGraph: {} } } });
  Object.assign(view, { layout, width: 267, height: 470 });
  assert.ok(view.fittedCamera().zoom > 1.45);
  view.height = 250;
  const { y, zoom } = view.fittedCamera();
  assert.ok(125 + (-40 - y) * zoom >= 40);
  assert.ok(125 + (40 - y) * zoom <= 250 - 92);
});

test('history visibility is independent, reversible and preserves direct links', () => {
  const { historyOptions, hiddenByHistory, graphSearch } = require('../.obsidian/plugins/deck-office/graph-layout.js');
  const active = note('Projects/X/ad-x.1_Active.md', { task_id: 'active', code: 'ad-x.1', status: 'running',
    related: ['ad-x.2', 'ad-x.3', 'ad-x.4'] });
  const closed = note('Projects/X/ad-x.2_Closed.md', { task_id: 'closed', code: 'ad-x.2', status: 'closed' });
  const accepted = note('Projects/X/ad-x.3_Accepted.md', { task_id: 'accepted', code: 'ad-x.3', status: 'completed', review_status: 'passed' });
  const cancelled = note('Projects/X/ad-x.4_Cancelled.md', { task_id: 'cancelled', code: 'ad-x.4', status: 'cancelled' });
  const cards = [active, closed, accepted, cancelled];
  const before = JSON.stringify(cards);
  const initial = buildGraphTopology(cards);
  assert.equal(initial.lateralEdges.length, 2);
  assert.equal(initial.nodes[accepted.id].historical, true);
  assert.equal(initial.nodes[closed.id].historical, true);
  assert.equal(initial.nodes[active.id].historical, false);
  const layout = computeLayout(initial, applyTimeFilter(initial));
  assert.equal(layout.nodes[accepted.id].historical, true);
  const GraphView = createGraphViewClass({ ItemView: class {} });
  const alphas = [];
  const fills = [];
  const ctx = { save() {}, restore() {}, setLineDash() {}, beginPath() {}, arc() {}, stroke() {}, fill() { fills.push(this.globalAlpha); } };
  for (const { id } of [active, closed, accepted]) {
    fills.length = 0;
    GraphView.prototype.drawNodes.call({ reducedMotion: () => true }, ctx, { [id]: { x: 1, y: 1 } },
      layout.nodes, { bg: '#000000', accent: '#ffffff' }, null, 1);
    alphas.push(fills[0]);
  }
  assert.deepEqual(alphas, [1, 0.56, 0.56]);
  assert.equal(initial.nodes[cancelled.id], undefined);
  const cancelledFailed = note('Projects/X/ad-x.5_CancelledFailed.md', {
    task_id: 'cancelled-failed', code: 'ad-x.5', status: 'cancelled', review_status: 'failed'
  });
  const withCancelled = buildGraphTopology([...cards, cancelledFailed], { showHistory: true, showCancelled: true });
  assert.equal(withCancelled.nodes[cancelled.id].historical, true);
  assert.equal(withCancelled.nodes[cancelledFailed.id].historical, true);
  const cancelledLayout = computeLayout(withCancelled, applyTimeFilter(withCancelled));
  assert.equal(cancelledLayout.nodes[cancelled.id].historical, true);
  assert.equal(cancelledLayout.nodes[cancelledFailed.id].historical, true);
  const { statusMarker } = require('../.obsidian/plugins/deck-office/graph-startree.js');
  assert.equal(statusMarker(cancelledLayout.nodes[cancelledFailed.id], 6), null);
  assert.equal(GraphView.prototype.formatDetailStatus.call({ lang: 'zh' }, cancelledLayout.nodes[cancelledFailed.id]), '已取消');
  const fillCounts = [];
  const cancelledAlphas = [];
  for (const { id } of [active, closed, accepted, cancelled, cancelledFailed]) {
    fills.length = 0;
    GraphView.prototype.drawNodes.call({ reducedMotion: () => true }, ctx, { [id]: { x: 1, y: 1 } },
      cancelledLayout.nodes, { bg: '#000000', accent: '#ffffff', dark: true }, null, 1);
    cancelledAlphas.push(fills[0]);
    fillCounts.push(fills.length);
  }
  assert.deepEqual(cancelledAlphas, [1, 0.56, 0.56, 0.56, 0.56]);
  assert.deepEqual(fillCounts, [3, 1, 1, 1, 1]);
  for (const showGraphHistory of [true, false]) for (const showExplorerHistory of [true, false]) {
    for (const showCancelledTasks of [true, false]) {
      const prefs = { showGraphHistory, showExplorerHistory, showCancelledTasks };
      const graph = buildGraphTopology(cards, historyOptions(prefs));
      const explorer = historyOptions(prefs, 'explorer');
      const local = buildGraphTopology(cards, historyOptions(prefs, 'local'));
      for (const item of [closed, accepted]) {
        assert.equal(!!graph.nodes[item.id], showGraphHistory);
        assert.equal(hiddenByHistory(item.frontmatter, explorer), !showExplorerHistory);
        assert.ok(local.lateralEdges.some(edge => edge.target === item.id));
      }
      assert.equal(!!graph.nodes[cancelled.id], showCancelledTasks);
      assert.equal(hiddenByHistory(cancelled.frontmatter, explorer), !showCancelledTasks);
      assert.equal(!!local.nodes[cancelled.id], showCancelledTasks);
      const search = graphSearch('tag:#sample -[status:cancelled]', historyOptions(prefs));
      assert.equal(search.includes('review_status:passed'), !showGraphHistory);
      assert.equal(search.includes('cancelled'), !showCancelledTasks);
      assert.equal(graphSearch(search, historyOptions()), 'tag:#sample -[status:cancelled]');
    }
  }
  assert.equal(JSON.stringify(cards), before);
});

test('graph rings follow task lifecycle and exclude hubs, deferred and accepted cards', () => {
  const cases = [
    ['open', null, 'open'], ['running', null, 'in_progress'], ['async', null, 'async'],
    ['completed', 'pending', 'attention'], ['blocked', null, 'attention'],
    ['completed', 'passed', null], ['closed', null, null], ['deferred', null, null],
    ['active', null, null]
  ];
  const items = cases.map(([status, review_status], i) => note('Projects/X/ad-x.' + (i+1) + '_Test.md',
    {status, review_status, ad_type: status === 'active' ? 'sub_hub' : 'task', code: 'ad-x.' + (i+1)}));
  const graph = buildGraphTopology(items);
  const layout = computeLayout(graph, applyTimeFilter(graph));
  const View = createGraphViewClass({ItemView: class {}});
  const view = Object.create(View.prototype);
  view.reducedMotion = () => true;
  items.forEach((item, i) => {
    const n = layout.nodes[item.id];
    assert.equal(n.activity, cases[i][2], item.id);
    view.styleNodes = view.posMap = { [item.id]: n };
    assert.equal(view.hasPulsingNodes(), ['attention','async','in_progress'].includes(n.activity));
    const strokes = [];
    const ctx = { save() {}, restore() {}, setLineDash() {}, beginPath() {}, arc() {}, stroke() { strokes.push(this.lineWidth); }, fill() {} };
    view.drawNodes(ctx, view.posMap, view.styleNodes, {bg:'#111111',text:'#eeeeee', dark: true}, null, 1);
    if (n.activity === 'async') assert.equal(strokes.length, 2);
    if (n.activity === 'in_progress') {
      assert.ok(strokes[0] >= 1.0 && strokes[0] <= 1.5);
      strokes.length = 0;
      view.drawNodes(ctx, view.posMap, view.styleNodes, {bg:'#111111',text:'#eeeeee', dark: true}, null, 3);
      assert.ok(strokes[0] * 3 >= 1.0 && strokes[0] * 3 <= 1.5);
    }
    const expectedStrokes = n.adType === 'sub_hub' ? 1 : (n.activity === 'async' ? 2 : (n.activity ? 1 : 0));
    assert.equal(strokes.length, expectedStrokes);
  });
});

test('ring ink preserves hue order and moves lightness away from the background', () => {
  const { projectRingColor } = require('../.obsidian/plugins/deck-office/graph-view.js');
  for (const hex of ['#5276A3','#7E69A3','#4D8D96','#578C6A','#9E5568','#A67152','#010203','#FDFEFF']) {
    const rgb = hex.slice(1).match(/../g).map(c => parseInt(c,16));
    for (const dark of [true,false]) {
      const channels = n => projectRingColor(hex,dark,n).match(/\d+/g).map(Number);
      const ring = channels(0), alert = channels(24);
      for (let i=0; i<3; i++) {
        assert.ok(dark ? alert[i] >= ring[i] && ring[i] >= rgb[i] : alert[i] <= ring[i] && ring[i] <= rgb[i]);
        for (let j=0; j<3; j++) assert.ok((ring[i]-ring[j]) * (rgb[i]-rgb[j]) >= 0);
      }
    }
  }
});

test('crowded outward fans use inner space without crossing neighboring territories', () => {
  const roots = Array.from({length: 9}, (_, i) => note('Projects/A/ad-a.' + (i+1) + '_Branch.md'));
  const items = roots.flatMap((root, i) => [root, ...Array.from({length: 8}, (_, j) =>
    note('Projects/A/ad-a.' + (i+1) + '.' + (j+1) + '_Leaf.md'))]);
  const topology = buildGraphTopology(items);
  const layout = computeLayout(topology, applyTimeFilter(topology));
  assertGeometry(layout);
  const { nodes } = layout;
  const hub = nodes['__hub__/A'];
  const parents = roots.map(root => nodes[root.id]);
  const radii = parents.map(p => distance(hub,p));
  assert.ok(Math.min(...radii) < 3 * hub.r);
  for (const n of Object.values(nodes)) {
    if (!parents.includes(nodes[n.parentId])) continue;
    for (const p of parents) {
      if (p === nodes[n.parentId]) continue;
      assert.ok(distance(n,nodes[n.parentId]) < distance(n,p));
      assert.ok(distance(n,p) >= n.r + p.r + 12);
    }
  }
});

test('nested sibling fans keep their order and clearance across unrelated projects', () => {
  const items = [];
  for (const project of ['Maple', 'Spruce']) {
    const prefix = 'Projects/' + project + '/ad-' + project.toLowerCase();
    for (let i = 1; i <= 8; i++) {
      const root = prefix + '.' + i;
      items.push(note(root + '_Root.md'));
      for (let j = 1; j <= 3 + i % 4; j++) items.push(note(root + '.' + j + '_Card.md'));
      for (let k = 1; k <= 5; k++) items.push(note(root + '.2.' + k + '_Tip.md'));
    }
  }
  const topology = buildGraphTopology(items);
  const layout = computeLayout(topology, applyTimeFilter(topology));
  assertGeometry(layout);
  assertGalaxies(layout);
  const nodes = Object.values(layout.nodes);
  for (const hub of nodes.filter(n => n.kind === 'project_hub')) {
    const roots = nodes.filter(n => n.parentId === hub.id).sort((a,b) => compareCodes(a.code,b.code));
    assert.equal(roots.length,8);
    const angles = roots.map(n => clockwise(angleBetween(hub,n),angleBetween(hub,roots[0])));
    assert.deepEqual(angles, [...angles].sort((a,b) => a-b));
    for (const root of roots) {
      const children = nodes.filter(n => n.parentId === root.id);
      const tips = nodes.filter(n => children.some(c => c.id === n.parentId));
      assert.equal(tips.length,5);
      for (const tip of tips) for (const other of tips) {
        if (tip !== other) assert.ok(distance(tip,other) >= tip.r + other.r);
      }
      const lengths = tips.map(n => distance(n,layout.nodes[n.parentId]));
      assert.ok(Math.max(...lengths) - Math.min(...lengths) > 1);
    }
  }
});
