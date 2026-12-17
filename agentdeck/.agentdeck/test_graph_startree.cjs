'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createHoverController, DEFAULT_HOVER_TIMINGS } = require('../.obsidian/plugins/deck-office/graph-hover.js');
const starTree = require('../.obsidian/plugins/deck-office/graph-startree.js');
const graphLayout = require('../.obsidian/plugins/deck-office/graph-layout.js');
const { createGraphViewClass } = require('../.obsidian/plugins/deck-office/graph-view.js');

const ROOT = path.resolve(__dirname, '..');

function makeNote(relPath, fm = {}) {
  return {
    id: relPath.replace(/\\/g, '/'),
    path: relPath,
    basename: relPath.split('/').pop().replace(/\.md$/, ''),
    mtime: Date.UTC(2026, 11, 14),
    ctime: Date.UTC(2026, 10, 1),
    frontmatter: fm
  };
}

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      tasks.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of tasks.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.entry.at)) {
            earliest = { id, entry };
          }
        }
        if (!earliest) break;
        tasks.delete(earliest.id);
        now = earliest.entry.at;
        earliest.entry.fn();
      }
      now = target;
    },
    pendingCount() {
      return tasks.size;
    }
  };
}

test('H4 progressive hover stages advance deterministically (0 -> 1 -> 2 -> 3 -> 4)', () => {
  const clock = createFakeClock();
  const stages = [];
  const ctrl = createHoverController({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onChange: (st) => stages.push(`${st.hoveredId || 'none'}:${st.stage}:${st.leaving ? 'L' : 'S'}`)
  });

  ctrl.pointerMove('n1');
  assert.equal(ctrl.stage, 1);
  clock.advance(139);
  assert.equal(ctrl.stage, 1);
  clock.advance(1); // 140ms
  assert.equal(ctrl.stage, 2);
  clock.advance(129);
  assert.equal(ctrl.stage, 2);
  clock.advance(1); // 270ms
  assert.equal(ctrl.stage, 3);
  clock.advance(409);
  assert.equal(ctrl.stage, 3);
  clock.advance(1); // 680ms
  assert.equal(ctrl.stage, 4);
  assert.deepEqual(stages, ['n1:1:S', 'n1:2:S', 'n1:3:S', 'n1:4:S']);
  ctrl.destroy();
});

test('H4 regression: leaving and re-entering SAME node within 65ms cancels leave and never drops to 0', () => {
  for (const reachMs of [20, 150, 290, 700]) {
    const clock = createFakeClock();
    const history = [];
    const ctrl = createHoverController({
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      onChange: (st) => history.push({ id: st.hoveredId, stage: st.stage, leaving: st.leaving })
    });

    ctrl.pointerMove('nodeA');
    clock.advance(reachMs);
    const stageBeforeLeave = ctrl.stage;
    assert.ok(stageBeforeLeave >= 1);

    // Leave for 30ms (< 65ms) while moving across empty pixels, then return to nodeA
    ctrl.pointerMove(null);
    clock.advance(15);
    ctrl.pointerMove(null); // moving further in empty space must NOT reset or extend leave timer
    clock.advance(15);
    assert.equal(ctrl.hoveredId, 'nodeA');
    assert.equal(ctrl.leaving, true);

    ctrl.pointerMove('nodeA');
    assert.equal(ctrl.hoveredId, 'nodeA');
    assert.equal(ctrl.leaving, false);
    assert.equal(ctrl.stage, stageBeforeLeave);

    // Advance past 65ms grace period: node must NOT disappear!
    clock.advance(120);
    assert.equal(ctrl.hoveredId, 'nodeA');
    assert.ok(ctrl.stage >= stageBeforeLeave);

    // Advance enough for all remaining higher stages to reach 4!
    clock.advance(800);
    assert.equal(ctrl.stage, 4);
    assert.ok(!history.some((h) => h.stage === 0), `Unexpected drop to stage 0 at reachMs=${reachMs}`);

    // Now genuinely leave > 65ms
    ctrl.pointerMove(null);
    clock.advance(DEFAULT_HOVER_TIMINGS.leaveGraceMs);
    assert.equal(ctrl.hoveredId, null);
    assert.equal(ctrl.stage, 0);
    assert.equal(clock.pendingCount(), 0);
    ctrl.destroy();
  }
});

test('H4 empty-space jitter does NOT infinitely extend the 65ms leave timer', () => {
  const clock = createFakeClock();
  const ctrl = createHoverController({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });
  ctrl.pointerMove('n1');
  clock.advance(300); // Stage 3
  ctrl.pointerMove(null);
  clock.advance(35);
  ctrl.pointerMove(null);
  clock.advance(30); // Total 65ms since first leave -> must clear!
  assert.equal(ctrl.hoveredId, null);
  assert.equal(ctrl.stage, 0);
  ctrl.destroy();
});

test('H4 A->B switching, rapid sweep, drag/zoom/filter reset, and destroy cleanup', () => {
  const clock = createFakeClock();
  const ctrl = createHoverController({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout
  });

  // Switch A -> B: A timers must not affect B
  ctrl.pointerMove('A');
  clock.advance(100);
  ctrl.pointerMove('B');
  assert.equal(ctrl.hoveredId, 'B');
  assert.equal(ctrl.stage, 1);
  clock.advance(60); // 160ms since A, 60ms since B -> B must remain stage 1
  assert.equal(ctrl.stage, 1);
  clock.advance(80); // 140ms since B -> B hits stage 2
  assert.equal(ctrl.stage, 2);

  // Rapid sweep A -> C -> empty -> no stale delayed callouts!
  ctrl.pointerMove('A');
  clock.advance(20);
  ctrl.pointerMove('C');
  clock.advance(20);
  ctrl.pointerMove(null);
  clock.advance(100);
  assert.equal(ctrl.hoveredId, null);
  assert.equal(ctrl.stage, 0);

  // syncVisibleNodes removes hidden filtered task immediately
  ctrl.pointerMove('filteredOut');
  assert.equal(ctrl.stage, 1);
  ctrl.syncVisibleNodes({ other: {} });
  assert.equal(ctrl.hoveredId, null);
  assert.equal(ctrl.stage, 0);
  assert.equal(clock.pendingCount(), 0);

  ctrl.pointerMove('cleanupNode');
  ctrl.destroy();
  clock.advance(1000);
  assert.equal(ctrl.hoveredId, null);
  assert.equal(clock.pendingCount(), 0);
});

test('H2 pixel-width CJK truncation avoids surrogate splitting and technical noise', () => {
  const ctx = {
    measureText(s) {
      let w = 0;
      for (const ch of Array.from(String(s || ''))) w += /[\u2e80-\uffff]/.test(ch) ? 11.5 : 6.5;
      return { width: w };
    }
  };
  assert.equal(starTree.stripCodeRedundancy('ad-xx.1', 'ad-xx.1 测试任务标题'), '测试任务标题');
  assert.equal(starTree.stripCodeRedundancy('ad-xx.1', 'XX.1 · 混合 Task Title'), '混合 Task Title');
  assert.equal(starTree.cleanTextValue(undefined), '');
  assert.equal(starTree.cleanTextValue('null'), '');

  const longTitle = '这是一个非常长的中文与英文 Mix 标题包含 🚀 Emoji 截断测试';
  const clipped = starTree.truncateToPixelWidth(ctx, longTitle, 110);
  assert.ok(clipped.endsWith('…'));
  assert.ok(ctx.measureText(clipped).width <= 110);
  // Ensure valid UTF-16 (no unpaired surrogates)
  assert.equal(Buffer.from(clipped, 'utf8').toString('utf8'), clipped);
});

test('H2 placement avoids UI zones, project hubs, edges, and canvas boundaries', () => {
  const placed = starTree.resolveH2CalloutPlacement({
    nodeId: 'leaf1',
    sx: 1520, // close to right edge & controls
    sy: 48,   // close to top edge & controls
    rPx: 5,
    width: 1600,
    height: 1000,
    stemLen: 18,
    gap: 4,
    titleSize: 11.5,
    codeSize: 9.8,
    line2: 'ad-t.1',
    blockW: 120,
    shelfLen: 126,
    isBent: true,
    circles: [{ id: 'hub', node: { kind: 'project_hub' }, sx: 1560, sy: 100, rPx: 18 }],
    screenEdges: [],
    accepted: [],
    uiZones: [{ left: 1290, top: 0, right: 1600, bottom: 56 }],
    pointerScreen: { x: 1520, y: 48 }
  });
  assert.ok(placed);
  // Must choose a SW-ish quadrant (side = -1, downward) inside bounds and clear of top-right controls
  assert.equal(placed.side, -1);
  assert.ok(placed.rect.left >= 8 && placed.rect.bottom <= 992);
  assert.equal(starTree.rectOverlapsRect(placed.rect, { left: 1290, top: 0, right: 1600, bottom: 56 }, 2, 2), false);
});

test('H2 hub hover renders active stats without duplicating hub title', () => {
  const calls = [];
  const ctx = {
    font: '', textAlign: '', textBaseline: '', globalAlpha: 1, strokeStyle: '', fillStyle: '', lineWidth: 1, lineJoin: '',
    save() {}, restore() {},
    measureText(s) { return { width: String(s || '').length * 6 }; },
    strokeText(t) { calls.push(['stroke', t]); },
    fillText(t) { calls.push(['fill', t]); }
  };
  const hub = { id: '__hub__/Orion', kind: 'project_hub', project: 'Orion', title: 'Orion' };
  const stats = new Map([['Orion', { total: 14, active: 3, async: 2, inProgress: 1, attention: 0, failed: 0, open: 0, historical: 11 }]]);
  const hubRects = new Map([['__hub__/Orion', { left: 200, right: 260, top: 200, bottom: 214 }]]);
  starTree.drawH2Callout(ctx, {
    node: hub,
    ci: { id: hub.id, node: hub, sx: 230, sy: 175, rPx: 14 },
    projectStats: stats,
    colorsById: { [hub.id]: '#B59AF2' },
    theme: starTree.STARTREE_THEMES.dark,
    dark: true,
    lang: 'zh',
    width: 1200,
    height: 800,
    lineP: 1,
    textP: 1,
    circles: [],
    screenEdges: [],
    accepted: [],
    hubRects,
    uiZones: []
  });
  const drawn = calls.filter(([k]) => k === 'fill').map(([, t]) => t);
  assert.equal(drawn.length, 1);
  assert.equal(drawn[0], '可见执行卡 14 · 2 外部运行 · 1 进行中');
  assert.ok(!drawn.includes('Orion'));
});

test('StarTree color resolution works for generic projects in dark and light themes with zero hardcoded project names', () => {
  const startreeSrc = fs.readFileSync(path.join(ROOT, '.obsidian/plugins/deck-office/graph-startree.js'), 'utf8');
  for (const forbidden of ['VDM Quantization', 'Coursework', 'Abroad', 'Event Camera', 'AAAMyData', 'AI_Workspace', 'graph-design-preview']) {
    assert.equal(startreeSrc.includes(forbidden), false, `Forbidden reference found: ${forbidden}`);
  }
  const darkCol = starTree.resolveStarTreeColor('#79B6F2', true);
  const lightCol = starTree.resolveStarTreeColor('#79B6F2', false);
  assert.ok(darkCol.startsWith('rgb(') && lightCol.startsWith('rgb('));
  assert.notEqual(darkCol, lightCol);
});

test('StarTree layout determinism, manual positions, and 1-card local stability', () => {
  const baseItems = [
    makeNote('Projects/Orion/Orion.md', { ad_type: 'project_hub', project: 'Orion', title: 'Orion' }),
    makeNote('Projects/Orion/ad-or.1_Coord.md', { ad_type: 'sub_hub', project: 'Orion', code: 'ad-or.1', parent: 'Orion', status: 'active' }),
    makeNote('Projects/Orion/ad-or.1.1_Task.md', { ad_type: 'task', project: 'Orion', code: 'ad-or.1.1', parent: 'ad-or.1', status: 'async' }),
    makeNote('Projects/Vega/Vega.md', { ad_type: 'project_hub', project: 'Vega', title: 'Vega' }),
    makeNote('Projects/Vega/ad-vg.1_Closed.md', { ad_type: 'task', project: 'Vega', code: 'ad-vg.1', parent: 'Vega', status: 'closed' }),
    makeNote('Inbox/ad-in.1_Solo.md', { ad_type: 'task', code: 'ad-in.1', status: 'open' })
  ];
  const t1 = graphLayout.buildGraphTopology(baseItems);
  const t2 = graphLayout.buildGraphTopology(baseItems);
  const l1 = graphLayout.computeLayout(t1, graphLayout.applyTimeFilter(t1));
  const l2 = graphLayout.computeLayout(t2, graphLayout.applyTimeFilter(t2));

  for (const id of Object.keys(l1.nodes)) {
    assert.equal(l1.nodes[id].x, l2.nodes[id].x);
    assert.equal(l1.nodes[id].y, l2.nodes[id].y);
  }
  assert.equal(l1.nodes['Projects/Orion/ad-or.1.1_Task.md'].activity, 'async');
  assert.equal(l1.nodes['Projects/Vega/ad-vg.1_Closed.md'].historical, true);

  // Manual projectPositions honored + adding 1 card to Orion leaves Vega hub exact when manual
  const manual = { Orion: { x: -240, y: 10 }, Vega: { x: 260, y: -30 } };
  const lManual1 = graphLayout.computeLayout(t1, graphLayout.applyTimeFilter(t1), { projectPositions: manual });
  const plusItems = [
    ...baseItems,
    makeNote('Projects/Orion/ad-or.1.2_NewTask.md', { ad_type: 'task', project: 'Orion', code: 'ad-or.1.2', parent: 'ad-or.1', status: 'running' })
  ];
  const tPlus = graphLayout.buildGraphTopology(plusItems);
  const lManual2 = graphLayout.computeLayout(tPlus, graphLayout.applyTimeFilter(tPlus), { projectPositions: manual });
  assert.equal(lManual2.nodes['Projects/Vega/Vega.md'].x, lManual1.nodes['Projects/Vega/Vega.md'].x);
  assert.equal(lManual2.nodes['Projects/Vega/Vega.md'].y, lManual1.nodes['Projects/Vega/Vega.md'].y);
});

test('GraphView zoom cap, SpriteCache bound, onClose timer disposal, and installer bundled list', async () => {
  // Zoom cap check: large zoom limits screen radius cleanly
  const hub = { kind: 'project_hub', r: 18 };
  const rAtZoom1 = starTree.nodeVisualRadius(hub, 1) * 1;
  const rAtZoom4 = starTree.nodeVisualRadius(hub, 4) * 4;
  assert.ok(rAtZoom4 <= 36.1 && rAtZoom4 >= rAtZoom1);

  // Bounded LRU SpriteCache
  const cache = new starTree.SpriteCache(3);
  cache.get('a', () => ({ id: 'a' }));
  cache.get('b', () => ({ id: 'b' }));
  cache.get('c', () => ({ id: 'c' }));
  cache.get('a', () => ({ id: 'a2' })); // refresh 'a'
  cache.get('d', () => ({ id: 'd' }));
  assert.equal(cache.size, 3);
  assert.equal(cache.map.has('b'), false);

  // Full GraphView draw + hoverCtrl cleanup on onClose + legacy settings preserved
  const GraphView = createGraphViewClass({ ItemView: class {} });
  const plugin = {
    lang: 'zh',
    settings: { showGraphHistory: true, graphProjectPositions: { Orion: { x: 100, y: 50 } } }
  };
  const view = new GraphView({}, plugin);
  view.width = 1000;
  view.height = 700;
  const calls = { clear: 0 };
  view.starTreeSprites = { size: 2, clear() { calls.clear += 1; } };
  view.hoverCtrl.pointerMove('fakeNode');
  assert.equal(view.hoverCtrl.hoveredId, 'fakeNode');
  await view.onClose();
  assert.equal(calls.clear, 1);
  assert.equal(view.hoverCtrl.hoveredId, null);
  assert.equal(view.starAnimRafId, 0);

  // Installation bundled list includes all StarTree runtime files
  const instSrc = fs.readFileSync(path.join(ROOT, '.agentdeck/core/src/core/installation.ts'), 'utf8');
  for (const f of ['graph-layout.js', 'graph-startree.js', 'graph-hover.js', 'graph-view.js', 'local-graph-view.js']) {
    assert.ok(instSrc.includes(`"${f}"`), `installation.ts missing bundled entry: ${f}`);
  }
});

test('project fans inherit their incoming direction across levels with staggered radii', () => {
  const notes = [makeNote('Projects/Delta/Delta.md')];
  for (const code of ['1', '1.1', ...Array.from({length: 9}, (_, i) => '1.1.' + (i + 1))]) {
    notes.push(makeNote('Projects/Delta/ad-d.' + code + '_Card.md'));
  }
  const topology = graphLayout.buildGraphTopology(notes);
  const {nodes} = graphLayout.computeLayout(topology, graphLayout.applyTimeFilter(topology));
  const [hub, root, parent, ...kids] = notes.map(n => nodes[n.id]);
  const forward = (a,b,c) => (b.x-a.x)*(c.x-b.x) + (b.y-a.y)*(c.y-b.y);
  assert.ok(forward(hub,root,parent) > 0);
  assert.ok(kids.every(k => forward(root,parent,k) > 0));
  const radii = kids.map(k => Math.hypot(k.x-parent.x,k.y-parent.y));
  assert.ok(Math.max(...radii) - Math.min(...radii) > 4);
  for (const k of kids) for (const j of kids) if (k !== j) {
    assert.ok(Math.hypot(k.x-j.x,k.y-j.y) > k.r + j.r);
  }
});

test('visible execution totals separate pending acceptance, blocked, open and running', () => {
  const cards = ['open','in_progress','async','blocked','completed','closed','failed'].map((status,i) =>
    makeNote('Projects/Delta/ad-d.'+(i+1)+'_Card.md',{status}));
  cards.push(makeNote('Projects/Delta/ad-d.8_Coord.md',{ad_type:'sub_hub',status:'in_progress'}));
  const t = graphLayout.buildGraphTopology(cards);
  const layout = graphLayout.computeLayout(t, graphLayout.applyTimeFilter(t));
  layout.nodes.bridge = {...layout.nodes[cards[0].id],bridge:true};
  layout.nodes.virtual = {...layout.nodes[cards[0].id],virtual:true};
  const stats = starTree.computeProjectStats(layout).get('Delta');
  assert.deepEqual(stats,{total:7,active:2,open:1,inProgress:1,async:1,attention:1,completedPending:1,historical:1,failed:1});
  assert.match(starTree.projectSummary(stats,false), /1 待验收/);
});

test('regular status ink follows each project in both themes and hubs have no aggregate stroke', () => {
  for (const dark of [true,false]) for (const activity of ['open','attention','in_progress','async','review']) {
    const inks = new Set();
    for (const base of ['#5276A3','#7E69A3','#578C6A']) {
      const strokes = [];
      const ctx = {beginPath(){},save(){},restore(){},arc(){},setLineDash(){},
        stroke(){strokes.push(this.strokeStyle);},fill(){assert.doesNotMatch(this.fillStyle,/F4B860|D97706|ffffff/i);}};
      const node = {kind:'card',activity,status:activity==='review'?'completed':activity};
      const color = starTree.resolveStarTreeColor(base,dark);
      starTree.drawStarTreeStatusIndicator(ctx,node,0,0,3,color,1,dark,1);
      assert.equal(strokes.length,activity==='async'?2:1);
      inks.add(strokes[0]);
    }
    assert.equal(inks.size,3);
  }
  assert.doesNotMatch(starTree.drawStarTreeNodes.toString(), /pStat|projectStats/);
});

test('overview titles avoid tiny satellites while ordinary identifiers stay hidden', () => {
  const View = createGraphViewClass({ItemView:class {}});
  const v = new View({},{settings:{}});
  Object.assign(v,{width:800,height:500,camera:{x:0,y:0,zoom:1},baseFitZoom:1});
  const nodes = {h:{id:'h',kind:'project_hub',x:0,y:0,r:18,label:'Delta',weight:80},
    k:{id:'k',kind:'card',x:0,y:34,r:2,depth:1,code:'ad-d.1',label:'Card',weight:4}};
  const labels=[];
  const ctx={measureText:t=>({width:t.length*6}),fillText:t=>labels.push(t)};
  const result=v.drawLabels(ctx,nodes,nodes,starTree.STARTREE_THEMES.dark,null,1);
  assert.deepEqual(labels,['Delta']);
  assert.equal(starTree.circleOverlapDepth(result.circleById.get('k'),result.hubRects.get('h'),4),0);
});

test('H2 detects a narrow obstacle between segment sample points', () => {
  assert.equal(starTree.segmentIntersectsRect(0,0,120,60,{left:8,right:12,top:4,bottom:6}),true);
  assert.equal(starTree.segmentIntersectsRect(0,0,120,60,{left:8,right:12,top:12,bottom:18}),false);
});

test('stationary geometry is reused only while layout, belt, viewport and camera agree', () => {
  const View = createGraphViewClass({ItemView:class {}});
  const v = new View({},{settings:{}});
  const nodes = {h:{id:'h',x:0,y:0,r:12,kind:'project_hub'}};
  v.current = {nodes,primaryEdges:[],galaxies:[]};
  const sample = (w=600) => {
    const {map,styles}=v.buildPositions();
    return v.screenGeometry(map,styles,w,400,1,72);
  };
  const initial=sample();
  assert.equal(sample(),initial);
  v.camera.x+=7;
  const panned=sample();
  assert.notEqual(panned,initial);
  assert.equal(panned.circles[0].sx,initial.circles[0].sx-7);
  assert.notEqual(sample(720),panned);
  const old=sample();
  v.beltAngle=0.2;
  assert.notEqual(sample(),old);
  const belt=sample();
  v.current={...v.current,nodes:{...nodes}};
  assert.notEqual(sample(),belt);
});

test('narrow fit keeps both external arcs with a smaller screen footprint', () => {
  const n = {kind:'card',r:2.2,activity:'async'};
  const radiusAt = zoom => {
    const arcs=[];
    const ctx={save(){},restore(){},beginPath(){},stroke(){},arc(x,y,r){arcs.push(r*zoom);}};
    starTree.drawStarTreeStatusIndicator(ctx,n,0,0,starTree.nodeVisualRadius(n,zoom),'#5276A3',1,true,zoom);
    assert.equal(arcs.length,2);
    return arcs[0];
  };
  assert.ok(radiusAt(0.28) < radiusAt(0.75) * 0.65);
  // The former 2.5 CSS pixel floor made two neighboring leaf markers overlap.
  for (const z of [0.28, 0.75, 1, 2, 4]) {
    const ratio = radiusAt(z) / (starTree.nodeVisualRadius(n,z) * z);
    assert.ok(ratio >= 1.35 && ratio <= 1.89);
    if (z >= 3) assert.ok(ratio <= 1.45);
  }
});

test('lifecycle transitions preserve leaf size and linear screen scaling', () => {
  const n = {kind:'card',adType:'task',r:2.2,depth:3};
  for (const zoom of [0.12,0.25,0.38,0.65,0.75,1,1.65,4]) {
    const normal = starTree.nodeVisualRadius(n,1);
    for (const activity of ['open','async','attention','in_progress',null]) {
      assert.equal(starTree.nodeVisualRadius({...n,activity},zoom),normal);
    }
    for (const status of ['failed','blocked','completed','closed','deferred']) {
      assert.equal(starTree.nodeVisualRadius({...n,status,reviewStatus:'pending'},zoom),normal);
    }
  }
});

test('adjacent markers share available clearance across grid boundaries without moving cores', () => {
  const View = createGraphViewClass({ItemView:class {}});
  const v = new View({},{settings:{}});
  const node={kind:'card',r:2.2,y:0,depth:3,activity:'async'};
  const nodes = {a:{...node,id:'a',x:-2.9},b:{...node,id:'b',x:2.9,activity:'attention'}};
  const snapshot=JSON.stringify(nodes);
  const {circles:[a,b]}=v.screenGeometry(nodes,nodes,720,450,1,72);
  assert.ok(a.marker.gap > 0 && b.marker.gap > 0);
  assert.ok(a.rPx + b.rPx <= b.sx-a.sx-0.349);
  assert.equal(a.core,b.core);
  assert.equal(JSON.stringify(nodes),snapshot);
});

test('wide overview finds a clear outer position for a long project title', () => {
  const View = createGraphViewClass({ItemView:class {}});
  const v = new View({},{settings:{}});
  Object.assign(v,{width:1200,height:600,camera:{x:0,y:0,zoom:1},baseFitZoom:1});
  const nodes = {h:{id:'h',kind:'project_hub',x:0,y:0,r:22,label:'Long Project Title',weight:90}};
  for (let y=-100; y<=100; y+=20) for (const x of [-48,48]) {
    const id = x + ',' + y;
    nodes[id]={id,kind:'card',x,y,r:6,depth:1,weight:1};
  }
  const ctx={measureText:t=>({width:t.length*9}),fillText(){}};
  const result=v.drawLabels(ctx,nodes,nodes,starTree.STARTREE_THEMES.dark,null,1);
  const rect=result.hubRects.get('h');
  assert.ok(rect);
  for (const c of result.circles) assert.equal(starTree.circleOverlapDepth(c,rect,4),0);
});

test('a tall fan can place its project title in a side pocket', () => {
  const View = createGraphViewClass({ItemView:class {}});
  const v = new View({},{settings:{}});
  Object.assign(v,{width:1000,height:340,camera:{x:0,y:0,zoom:1},baseFitZoom:1});
  const nodes = {h:{id:'h',kind:'project_hub',x:0,y:0,r:22,label:'Tall Project',weight:90}};
  for (let y=-160; y<=160; y+=16) for (const x of [-52,52]) {
    const id = x + ',' + y;
    nodes[id]={id,kind:'card',x,y,r:5,depth:1,weight:1};
  }
  const ctx={measureText:t=>({width:t.length*12}),fillText(){}};
  const result=v.drawLabels(ctx,nodes,nodes,starTree.STARTREE_THEMES.dark,null,1);
  const rect=result.hubRects.get('h');
  assert.ok(rect && (rect.right < 448 || rect.left > 552));
  for (const c of result.circles) assert.equal(starTree.circleOverlapDepth(c,rect,4),0);
});
