'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { OfficeStore } = require('../.obsidian/plugins/deck-office/reader.cjs');
const { buildWorkbench } = require('../.obsidian/plugins/deck-office/workbench.cjs');
const { INBOX_FILTER_KEY } = require('../.obsidian/plugins/deck-office/graph-layout.js');
const { aggregateTelemetry } = require('../.obsidian/plugins/deck-office/telemetry-view.js');

const { directoryModel, renderDirectory } = require('../.obsidian/plugins/deck-office/workbench.js');
const directoryCard = (code, parent, status, extra = {}) => ({
  note: {path:'P/' + code + '.md', basename:code},
  meta: {code, parent, project:'P', status, ...extra},
});
const directoryHub = (code, parent, status) => directoryCard(code, parent, status, {ad_type:'sub_hub'});
const directoryRoot = {project:'P', ad_type:'project_hub'};
const directoryLabels = {
  en: {active:'Active', archived:'Archived', open:'Ready', in_progress:'Running', async:'External',
    attention:'Needs you', deferred:'Deferred', history:'History', cancelled:'Cancelled'},
  zh: {active:'活跃', archived:'已归档', open:'待开始', in_progress:'进行中', async:'外部运行',
    attention:'待我处理', deferred:'暂缓', history:'历史', cancelled:'已取消'},
};

function createDirectoryDom() {
  const doc = { activeElement: null };
  class Node {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.handlers = {};
      this.className = '';
      this.ownerDocument = doc;
      this.hidden = false;
      this.textContent = '';
      this.style = { setProperty(key, value) { this[key] = value; } };
      this.classList = { add: (value) => { this.className += ' ' + value; } };
    }
    appendChild(el) { el.parent = this; this.children.push(el); return el; }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key]; }
    removeAttribute(key) { delete this.attributes[key]; }
    addEventListener(name, callback) { this.handlers[name] = callback; }
    click() { this.handlers.click?.({ preventDefault() {}, stopPropagation() {} }); }
    replaceChildren() { this.children = []; }
    matchesClass(name) { return this.className.split(/\s+/).includes(name); }
    walk(predicate) {
      return this.children.flatMap(child => [
        ...(predicate(child) ? [child] : []), ...child.walk(predicate),
      ]);
    }
    find(predicate) { return this.walk(predicate)[0]; }
  }
  doc.createElement = tag => new Node(tag);
  return doc;
}

test('directory keeps direct levels while deep activity still marks ancestor hubs', () => {
  const a = directoryHub('A', null, 'active');
  const b = directoryHub('B', null, 'archived');
  const nested = directoryHub('nested', '[[P/A.md|A]]', 'active');
  nested.meta.aliases = ['old'];
  const other = directoryHub('other', 'B', 'active');
  const notes = [a,b,nested,other,directoryCard('one','old','async'),directoryCard('two','nested','async'),
    directoryCard('three','other','in_progress'),directoryCard('foreign','A','async',{project:'Q'})];
  const view = hub => directoryModel(hub, notes);
  let root = view(directoryRoot);
  assert.deepEqual(root.rows.map(r => [r.code, r.group]), [['A','active'],['B','active']]);
  assert.deepEqual(root.rows[0].children[0].children, undefined, 'level two never exposes a third level');
  assert.deepEqual(root.rows[0].children.map(r => [r.code, r.group]), [['nested','active']]);
  assert.ok(!root.rows.some(r => r.children?.some(c => c.code === 'one' || c.code === 'two')),
    'deep active tasks are never promoted to a higher row');
  assert.deepEqual(root.rows[1].children.map(r => r.code), ['other']);
  assert.deepEqual(view(a.meta).rows.map(r => r.code), ['nested']);
  assert.deepEqual(view(a.meta).rows[0].children.map(r => [r.code, r.group]), [['one','async'],['two','async']]);
  assert.deepEqual(view(nested.meta).rows.map(r => [r.code, r.group]), [['one','async'],['two','async']]);
  notes[6].meta.status = 'closed';
  root = view(directoryRoot);
  assert.deepEqual(root.rows.map(r => [r.code, r.group]), [['A','active'],['B','archived']]);
  assert.equal(view(b.meta).rows[0].group, 'archived');
  other.meta.status = 'archived';
  assert.equal(view(directoryRoot).rows.find(r => r.code === 'B').group, 'archived');
  notes[6].meta.status = 'in_progress';
  assert.equal(view(directoryRoot).rows.find(r => r.code === 'B').group, 'active');
});

test('directory keeps archived coordinators, history, deferred and cancelled rows in one natural list', () => {
  const notes = [directoryHub('hub',null,'archived'), directoryCard('accepted',null,'completed',{review_status:'passed'}),
    directoryCard('pending',null,'completed',{review_status:'pending'}),directoryCard('closed',null,'closed'),
    directoryCard('later',null,'deferred'),directoryCard('cancel',null,'cancelled'),directoryHub('loop','loop','active')];
  const model = directoryModel(directoryRoot,notes);
  assert.deepEqual(model.rows.map(r => [r.code,r.group]), [
    ['accepted','history'],['closed','history'],['hub','archived'],['later','deferred'],['pending','attention'],
  ]);
  assert.equal(model.rows.find(r => r.code === 'pending').reason, 'acceptance');
  assert.equal(model.rows.find(r => r.code === 'hub').coordinator, true);
  const shown = directoryModel(directoryRoot,notes,null,true);
  assert.deepEqual(shown.rows.map(r => [r.code,r.group]), [
    ['accepted','history'],['cancel','cancelled'],['closed','history'],['hub','archived'],['later','deferred'],['pending','attention'],
  ]);
});

test('directory accepts live state updates while keeping hub labels derived', () => {
  const notes=[directoryHub('root',null,'active'),directoryCard('task','root','in_progress')];
  const task={file:'P/task.md',code:'task',status:'async',group:'async'};
  let model = directoryModel(directoryRoot,notes,{current:[task]});
  assert.equal(model.rows[0].children[0].group,'async');
  assert.equal(model.rows[0].group,'active');
  model = directoryModel(directoryRoot,notes,{history:[{...task,status:'closed'}]});
  assert.equal(model.rows[0].group,'archived');
  assert.equal(model.rows[0].children[0].group,'history');
});

test('directory activity rolls up planning, deferred, accepted and resumed work without writing metadata', () => {
  const root = directoryHub('A',null,'archived');
  const plan = directoryHub('B','A','active');
  plan.meta.task_id = 'planning-id';
  const notes = [root,plan];
  const view = (retained=[]) => directoryModel(directoryRoot, notes, null, false, retained);
  assert.equal(view().rows[0].group,'active');
  const task = directoryCard('C','B','deferred');
  notes.push(task, directoryCard('done','B','closed'));
  assert.equal(view().rows[0].group,'deferred');
  assert.equal(view(['planning-id']).rows[0].group,'active');
  task.meta.status = 'completed';
  task.meta.review_status = 'pending';
  assert.equal(view().rows[0].group,'active');
  assert.equal(view().rows[0].children[0].group,'active');
  assert.equal(directoryModel(plan.meta, notes).rows.find(r => r.code === 'C').reason, 'acceptance');
  task.meta.review_status = 'passed';
  assert.equal(view().rows[0].group,'archived');
  assert.equal(view(['planning-id']).rows[0].group,'active');
  task.meta.status = 'async';
  assert.equal(view().rows[0].group,'active');
  assert.equal(view().rows[0].children[0].group,'active');
  assert.equal(plan.meta.status,'active');
  assert.equal(root.meta.status,'archived');
});

test('directory sorts siblings naturally across roles and states with unnumbered rows last', () => {
  const notes = [
    directoryCard('ad-p.1.10', null, 'closed'),
    directoryCard('ad-p.1', null, 'in_progress'),
    directoryHub('ad-p.1.2', null, 'active'),
    directoryHub('ad-p.2', null, 'archived'),
    directoryCard('ad-p', null, 'open'),
  ];
  const model = directoryModel(directoryRoot, notes);
  assert.deepEqual(model.rows.map(r => r.code), ['ad-p.1','ad-p.1.2','ad-p.1.10','ad-p.2','ad-p']);
  assert.deepEqual(model.rows.map(r => r.coordinator), [false,true,false,true,false]);
});

test('hub directory renders only one extra level, re-roots on titles and preserves expanded rows on refresh', () => {
  const branch = directoryHub('ad-p.1', null, 'active');
  const nested = directoryHub('ad-p.1.1', 'ad-p.1', 'active');
  const leaf = directoryCard('ad-p.1.1.1', 'ad-p.1.1', 'in_progress');
  const closed = directoryCard('ad-p.1.1.2', 'ad-p.1.1', 'closed');
  const notes = [branch, nested, leaf, closed];
  const rootModel = directoryModel(directoryRoot, notes);
  assert.deepEqual(rootModel.rows.map(r => [r.code, r.group]), [['ad-p.1','active']]);
  assert.deepEqual(rootModel.rows[0].children.map(r => [r.code, r.group]), [['ad-p.1.1','active']]);
  assert.equal(rootModel.rows[0].children[0].children, undefined);
  assert.ok(!JSON.stringify(rootModel).includes('ad-p.1.1.1'));
  const subModel = directoryModel(branch.meta, notes);
  assert.deepEqual(subModel.rows.map(r => r.code), ['ad-p.1.1']);
  assert.deepEqual(subModel.rows[0].children.map(r => r.code), ['ad-p.1.1.1','ad-p.1.1.2']);
  const doc = createDirectoryDom();
  const container = doc.createElement('div');
  const expanded = new Set();
  const opened = [];
  const labels = directoryLabels.en;
  const options = {expanded, en:true, labels, openLink:path => opened.push(path)};
  renderDirectory(container, rootModel, options);
  const lines = node => node.walk(el => el.matchesClass('ad-directory-line'));
  const toggles = node => node.walk(el => el.matchesClass('ad-directory-toggle'));
  const codes = node => lines(node).flatMap(line =>
    line.children.filter(el => el.matchesClass('ad-code')).map(el => el.dataset.adCopy));
  assert.deepEqual(codes(container), ['ad-p.1','ad-p.1.1']);
  assert.equal(lines(container).length, 2, 'root view never renders the third level');
  let toggle = toggles(container)[0];
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  let children = container.children.find(el => el.matchesClass('ad-directory-children'));
  assert.equal(children.hidden, true);
  assert.equal(toggles(children.children[0]).length, 0, 'level two rows have no toggle');
  assert.deepEqual(children.children[0].children.map(el => el.className),
    ['ad-directory-arrow','ad-directory-label','ad-code','internal-link']);
  assert.equal(children.children[0].children[0].getAttribute('aria-hidden'), 'true');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(children.hidden, false);
  assert.ok(expanded.has('P/ad-p.1.md'));
  renderDirectory(container, directoryModel(directoryRoot, notes), options);
  toggle = toggles(container)[0];
  children = container.children.find(el => el.matchesClass('ad-directory-children'));
  assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'refresh keeps an expanded branch open');
  assert.equal(children.hidden, false);
  const line = container.children.find(el => el.matchesClass('ad-directory-line'));
  line.children.find(el => el.matchesClass('internal-link')).click();
  assert.deepEqual(opened, ['P/ad-p.1.md']);
  renderDirectory(container, subModel, {expanded:new Set(), en:true, labels, openLink:path => opened.push(path)});
  toggle = toggles(container)[0];
  children = container.children.find(el => el.matchesClass('ad-directory-children'));
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(children.hidden, true);
  assert.deepEqual(codes(children), ['ad-p.1.1.1','ad-p.1.1.2']);
  toggle.click();
  assert.equal(children.hidden, false);
  assert.equal(toggles(children).length, 0, 'opening a level two row still exposes no third-level toggle');
});

test('directory renders hub state labels, review labels and respects cancelled visibility in both languages', () => {
  const activeHub = directoryHub('ad-p.1', null, 'active');
  const pending = directoryCard('ad-p.1.2', 'ad-p.1', 'completed', {review_status:'pending'});
  const archivedHub = directoryHub('ad-p.2', null, 'archived');
  const cancelled = directoryCard('ad-p.2.1', 'ad-p.2', 'cancelled');
  const deferredHub = directoryHub('ad-p.3', null, 'active');
  const later = directoryCard('ad-p.3.1', 'ad-p.3', 'deferred');
  const notes = [activeHub, pending, archivedHub, cancelled, deferredHub, later];
  const model = directoryModel(directoryRoot, notes);
  assert.deepEqual(model.rows.map(r => [r.code, r.group]), [
    ['ad-p.1','active'],['ad-p.2','archived'],['ad-p.3','deferred'],
  ]);
  assert.deepEqual(model.rows[0].children.map(r => [r.code, r.group]), [['ad-p.1.2','attention']]);
  assert.equal(model.rows[1].children, undefined, 'a cancelled-only branch has no visible toggle');
  assert.deepEqual(model.rows[2].children.map(r => [r.code, r.group]), [['ad-p.3.1','deferred']]);
  const doc = createDirectoryDom();
  const render = (data, lang) => {
    const container = doc.createElement('div');
    renderDirectory(container, data, {expanded:new Set(), en:lang === 'en',
      labels:directoryLabels[lang], openLink(){}});
    return container;
  };
  const lines = node => node.walk(el => el.matchesClass('ad-directory-line'));
  const labelText = line => line.walk(el => el.matchesClass('ad-directory-label'))[0]
    .textContent.replace(/^[▸▾]\s*/, '');
  const zh = render(model, 'zh');
  assert.deepEqual(lines(zh).filter(el => !el.matchesClass('is-nested')).map(labelText),
    ['活跃','已归档','暂缓']);
  assert.deepEqual(lines(zh).filter(el => el.matchesClass('is-nested')).map(labelText),
    ['待验收','暂缓']);
  const en = render(model, 'en');
  assert.deepEqual(lines(en).filter(el => !el.matchesClass('is-nested')).map(labelText),
    ['Active','Archived','Deferred']);
  assert.deepEqual(lines(en).filter(el => el.matchesClass('is-nested')).map(labelText),
    ['Review','Deferred']);
  const topLines = lines(en).filter(el => !el.matchesClass('is-nested'));
  assert.equal(topLines[1].walk(el => el.matchesClass('ad-directory-toggle')).length, 0);
  const shown = directoryModel(directoryRoot, notes, null, true);
  assert.deepEqual(shown.rows[1].children.map(r => [r.code, r.group]), [['ad-p.2.1','cancelled']]);
  const visible = render(shown, 'en');
  assert.deepEqual(lines(visible).filter(el => el.matchesClass('is-nested')).map(labelText),
    ['Review','Cancelled','Deferred']);
  const visibleTop = lines(visible).filter(el => !el.matchesClass('is-nested'));
  assert.equal(visibleTop[1].walk(el => el.matchesClass('ad-directory-toggle')).length, 1);
});

test('directory gives execution rows a fixed arrow slot and sets the full title tooltip', () => {
  const longTitle = '一个足够长的标题用于验证单行省略与完整悬停提示';
  const task = directoryCard('ad-p.1', null, 'in_progress', {title: longTitle});
  const model = directoryModel(directoryRoot, [task]);
  assert.equal(model.rows[0].title, longTitle);
  const doc = createDirectoryDom();
  const container = doc.createElement('div');
  renderDirectory(container, model, {expanded:new Set(), en:false,
    labels:directoryLabels.zh, openLink(){}});
  const line = container.children.find(el => el.matchesClass('ad-directory-line'));
  assert.deepEqual(line.children.map(el => el.className),
    ['ad-directory-arrow','ad-directory-label','ad-code','internal-link']);
  assert.equal(line.children[0].getAttribute('aria-hidden'), 'true');
  assert.equal(line.children[0].walk(el => el.matchesClass('ad-directory-toggle')).length, 0);
  assert.equal(line.children[3].title, longTitle);
});

test('workbench reader shares project and current status counts and keeps quiet project links', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-workbench-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.parse('2026-12-10T16:30:00Z');
  const write = (relative, props, body = '') => {
    const filename = path.join(root, relative);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, ['---', ...Object.entries(props).map(([key, value]) =>
      key + ': ' + JSON.stringify(value)), '---', '', body].join('\n'));
  };
  write('Projects/Busy/Busy.md', { ad_type: 'project_hub', project: 'Busy' }, [
    '<div class="ad-header"><span class="ad-hub-role ad-hub-role-coordinator">Project Hub</span> Busy</div>',
    '<div class="ad-meta"><span><b>Project Code</b> ex</span></div>',
    '',
    '> [!ad-goal] Positioning & Goal',
    '',
    '## Direct Children',
    '',
    '- <span class="ad-hub-role ad-hub-role-task">Task</span> <span class="ad-code">ad-ex.8.1</span> [[Projects/Busy/ad-ex.8.1_Task|Sample]]',
    '',
  ].join('\n'));
  write('Projects/Quiet/Quiet.md', { ad_type: 'project_hub', project: 'Quiet', initialized_at: '2026-11-06T00:00:00Z' });
  const stamp = '2026-12-10T16:00:00Z';
  const values = ['running', 'async', 'queued', 'paused', 'completed', 'closed', 'cancelled'];
  for (const [index, status] of values.entries()) {
    const code = 'ad-ex.8.' + (index + 1);
    write('Projects/Busy/' + code + '_Task.md', {
      task_id: code, title: 'EX.8.' + (index + 1) + ' Sample', code, status, updated_at: stamp,
      review_status: status === 'completed' ? 'pending' : 'passed',
    });
  }
  write('Inbox/ad-b83f_Task.md', {
    task_id: 'misc', code: 'ad-b83f', title: 'An inbox task', status: 'blocked', updated_at: stamp,
  });
  write('Projects/Quiet/Old.md', {
    task_id: 'old', title: 'Archived', status: 'closed', updated_at: '2026-11-10T16:00:00Z',
  });
  write('Projects/Busy/old-copy.md', {
    task_id: 'ad-ex.8.1', title: 'Old title', status: 'deferred', updated_at: '2026-11-10T16:00:00Z',
  });
  const workbench = new OfficeStore(root, { quota: false, now: () => now }).snapshot().workbench;
  assert.equal(workbench.inbox, 'Inbox');
  assert.deepEqual(workbench.groups, [
    { name: 'Busy', collapsed: false }, { name: INBOX_FILTER_KEY, collapsed: false },
  ]);
  assert.deepEqual(workbench.projects[0].counts, {
    in_progress: 1, async: 1, open: 1, blocked: 0, deferred: 1, completed: 1, attention: 1, delivered: 1,
  });
  assert.equal(workbench.projects[0].current, workbench.current.filter((task) => task.project === 'Busy').length);
  assert.deepEqual(workbench.projects.map((project) => [project.hub, project.quiet]), [
    ['Projects/Busy/Busy.md', false], [null, false], ['Projects/Quiet/Quiet.md', true],
  ]);
  assert.equal(workbench.current.find((task) => task.code === 'ad-ex.8.1').title, 'Sample');
  assert.equal(workbench.current.find((task) => task.code === 'ad-ex.8.1').taskId, 'ad-ex.8.1');
  assert.deepEqual(workbench.recent.map((task) => task.status), ['closed']);
});

test('an existing Chinese Other Tasks folder supplies the workbench Inbox label', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-workbench-other-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Other Tasks'));
  fs.writeFileSync(path.join(root, 'Other Tasks', 'ad-demo_Sample.md'),
    '---\ntask_id: sample\ncode: ad-demo\nstatus: open\n---\n');
  const snapshot = new OfficeStore(root).snapshot();
  assert.equal(snapshot.lang, 'zh');
  assert.equal(snapshot.workbench.inbox, 'Other Tasks');
  assert.equal(snapshot.workbench.current.length, 1);
});

test('workbench ranks actions first, folds only stale ready groups and separates accepted deliveries', () => {
  const now = Date.parse('2026-12-11T01:00:00Z');
  const hour = 3600000;
  const task = (project, status, hours, code, meta = {}) => ({
    file: 'Projects/' + project + '/' + code + '.md',
    data: {
      task_id: code, code, status,
      updated_at: new Date(now - hours * hour).toISOString(), ...meta,
    },
  });
  const entries = [
    task('Alpha Backlog', 'open', 2, 'ad-1'),
    task('Zeta Running', 'in_progress', 25, 'ad-2'),
    task('Next Review', 'completed', 3, 'ad-3', { review_status: 'pending' }),
    task('Already Delivered', 'completed', 1, 'ad-4', { review_status: 'passed' }),
    task('Already Delivered', 'closed', 2, 'ad-5'),
    task('Stale Ready', 'open', 25, 'ad-6'),
    task('Exact 24h', 'open', 24, 'ad-7'),
    task('Attention Ready', 'open', 30, 'ad-8', { handoff_pending: true }),
    task('Deferred Only', 'deferred', 40, 'ad-9'),
    task('Still External', 'async', 8, 'ad-10'),
    task('Old History', 'closed', 169, 'ad-11'),
    task('Review Without Property', 'completed', 9, 'ad-12'),
    task('Zeta Running', 'open', 1, 'ad-13'),
    { ...task('Misc', 'in_progress', 0, 'ad-14'), file: 'Inbox/ad-14.md' },
  ];
  const snapshot = buildWorkbench({
    entries, now, inbox: 'Inbox', taskCode: (code) => code, timestamp: Date.parse,
    pendingAlerts: { stagedCommands: [], handoffs: [] }, stagedCount: 0,
    executionTaskIds: new Set(['ad-2']),
  });
  assert.equal(snapshot.current.find(row => row.code === 'ad-2').executionActive, true);
  assert.equal(snapshot.current.find(row => row.code === 'ad-3').executionActive, false);
  // Only fresh execution evidence makes a group active; workflow status alone does not.
  assert.deepEqual(snapshot.groups, [
    { name: 'Zeta Running', collapsed: false },
    { name: 'Alpha Backlog', collapsed: false }, { name: 'Next Review', collapsed: false },
    { name: 'Still External', collapsed: false }, { name: 'Review Without Property', collapsed: false },
    { name: 'Exact 24h', collapsed: false },
    { name: 'Stale Ready', collapsed: true }, { name: 'Attention Ready', collapsed: false },
    { name: INBOX_FILTER_KEY, collapsed: false },
  ]);
  assert.deepEqual(snapshot.deferred.map(row => row.project), ['Deferred Only']);
  assert.deepEqual(snapshot.current.filter((row) => row.project === 'Zeta Running').map((row) => row.status),
    ['in_progress', 'open']);
  const delivered = snapshot.projects.find((project) => project.name === 'Already Delivered');
  assert.deepEqual([delivered.quiet, delivered.counts.delivered, delivered.current], [true, 2, 0]);
  assert.deepEqual(snapshot.recent.map((row) => row.code), ['ad-4', 'ad-5']);
  assert.ok(snapshot.current.find((row) => row.code === 'ad-12').attention);
  assert.equal(snapshot.totals.delivered, 2);
});

test('localized inbox folders share the graph filter key, live metrics and quiet fallback', () => {
  const now = Date.parse('2026-12-11T01:00:00Z');
  const stamp = '2026-12-10T19:00:00Z';
  const inboxEntry = (folder, status, taskId) => ({
    file: folder + '/' + taskId + '.md',
    data: { task_id: taskId, status, updated_at: stamp, project: 'Ignored stale project metadata' },
  });
  const delivered = inboxEntry('其他任务', 'closed', 'ad-delivered');
  const drafts = [
    inboxEntry('Inbox', 'running', 'ad-active'),
    inboxEntry('其他任务', 'completed', 'ad-review'),
    {
      file: 'Projects/Formal/ad-ready.md',
      data: { task_id: 'ad-ready', status: 'open', updated_at: stamp },
    },
  ];
  for (const inbox of ['Inbox', '其他任务']) {
    const options = {
      now, inbox, taskCode: (code) => code, timestamp: Date.parse,
      pendingAlerts: { stagedCommands: [], handoffs: [] }, stagedCount: 0,
    };
    const active = buildWorkbench({ ...options, entries: [delivered, ...drafts] });
    const cards = active.projects.filter((project) => !project.quiet);
    assert.equal(active.inbox, inbox);
    assert.deepEqual(cards.map(({ name }) => name), ['Formal', INBOX_FILTER_KEY]);
    assert.deepEqual(cards[1].counts, {
      in_progress: 1, async: 0, open: 0, blocked: 0, deferred: 0, completed: 1, attention: 1, delivered: 1,
    });
    assert.equal(cards[1].hub, null);
    assert.equal(cards[1].updated, Date.parse(stamp));
    assert.deepEqual(active.current.filter((task) => task.project === INBOX_FILTER_KEY).map((task) => [task.status, task.taskId]),
      [['completed', 'ad-review'], ['in_progress', 'ad-active']]);
    assert.equal(active.recent[0].taskId, 'ad-delivered');
    assert.deepEqual(active.totals, { ...cards[1].counts, open: 1, commands: 0 });

    const quiet = buildWorkbench({ ...options, entries: [delivered] });
    assert.equal(quiet.current.length, 0);
    assert.equal(quiet.projects.length, 1);
    assert.deepEqual(quiet.projects.map(({ name, quiet, counts, hub }) => [name, quiet, counts.delivered, hub]),
      [[INBOX_FILTER_KEY, true, 1, null]]);
    const empty = buildWorkbench({ ...options, entries: [] });
    assert.deepEqual(empty.projects.map(({ name, quiet, updated }) => [name, quiet, updated]),
      [[INBOX_FILTER_KEY, true, 0]]);
  }
});

test('30-day telemetry normalizes model spelling within an agent and preserves first-pass and cache denominators', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-telemetry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runDir = path.join(root, '.agentdeck', 'raw', 'by-id', 'fixture');
  fs.mkdirSync(runDir, { recursive: true });
  const now = Date.parse('2026-12-10T16:30:00Z');
  for (const [index, run] of [
    { model: 'gemini-4-neon', agent: 'antigravity', started_at: '2026-11-24T16:00:00Z', first_pass: true },
    { model: 'Gemini 4 Neon', agent: 'antigravity', started_at: '2026-12-10T07:00:00Z' },
    { model: 'GEMINI_4_NEON', agent: 'antigravity', started_at: '2026-12-10T08:00:00Z', first_pass: false },
    { model: 'Gemini 4 Neon', agent: 'gemini', started_at: '2026-12-10T09:00:00Z', first_pass: true, project: 'Other' },
  ].entries()) {
    fs.writeFileSync(path.join(runDir, index + '.run.json'), JSON.stringify({
      run_id: String(index + 1), state: 'completed', project: 'Sample',
      usage: { inputTokens: 100, cachedInputTokens: 60, outputTokens: 20 }, ...run,
    }));
  }
  const runs = new OfficeStore(root, { quota: false, now: () => now }).snapshot().telemetry.runs;
  assert.deepEqual(new Set(runs.map((run) => run.modelKey)), new Set(['gemini-4-neon']));
  assert.equal(runs.find((run) => run.model === 'Gemini 4 Neon' && run.agent === 'antigravity').firstPassDenominator, 0);
  const month = aggregateTelemetry(runs, 'Sample', 30, now);
  assert.equal(month.models.length, 1);
  assert.equal(month.models[0].name, 'Gemini 4 Neon');
  assert.deepEqual(month.totals, { calls: 3, completed: 3, first: 1, observed: 2, input: 300, cacheInput: 300, cacheSamples: 3, cached: 180, output: 60, outputs: 3 });
  assert.ok(month.series.some((day) => !day.calls));
  assert.equal(aggregateTelemetry(runs, 'Sample', 7, now).totals.calls, 2);
  assert.equal(aggregateTelemetry(runs, '', 14, now).models.length, 2);
});

test('workbench retains complete alert reasons beyond the Office notification cap', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-workbench-alerts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, '.agentdeck/state');
  const inbox = path.join(root, 'Inbox');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(inbox);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(state, 'agentdeck.db'));
  db.exec([
    'CREATE TABLE tasks (id TEXT PRIMARY KEY, agent TEXT, status TEXT)',
    'CREATE TABLE staged_commands (id TEXT PRIMARY KEY, task_id TEXT, command TEXT, cwd TEXT, purpose TEXT, created_at TEXT, status TEXT)',
    'CREATE TABLE notices (id INTEGER PRIMARY KEY, task_id TEXT, kind TEXT, message TEXT, created_at TEXT, delivered_at TEXT)',
  ].join(';'));
  const task = db.prepare('INSERT INTO tasks VALUES (?, ?, ?)');
  const stamp = '2026-12-10T16:00:00Z';
  for (const [id, code, metadata] of [
    ['commands', 'ad-cmd1', 'staged_commands_count: 1'],
    ['handoff', 'ad-hnd1', ''],
    ['stale', 'ad-old1', 'staged_commands_count: 9\nhas_pending_commands: true'],
  ]) {
    task.run(id, 'codex', 'queued');
    fs.writeFileSync(path.join(inbox, code + '.md'), [
      '---', 'task_id: ' + id, 'code: ' + code, 'status: open', 'updated_at: ' + stamp, metadata, '---',
    ].join('\n'));
  }
  for (const status of ['completed','closed','cancelled']) {
    task.run(status, 'codex', status);
    db.prepare('INSERT INTO staged_commands VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'zzz' + status, status, 'historical', '.', 'must not surface', stamp, 'staged');
  }
  for (let i = 0; i < 23; i++) {
    db.prepare('INSERT INTO staged_commands VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'cmd' + i, 'commands', 'example', '.', 'fixture', stamp, 'staged');
    db.prepare('INSERT INTO notices VALUES (?, ?, ?, ?, ?, NULL)').run(
      i + 1, null, 'web_handoff', JSON.stringify({ cardCode: i === 0 ? 'AD-HND1' : 'ad-missing' }), stamp);
  }
  db.close();
  fs.writeFileSync(path.join(inbox, 'ad-mirror1.md'),
    '---\ntask_id: mirror\ncode: ad-mirror1\nstatus: open\nhas_pending_commands: true\nhandoff_pending: true\n---\n');
  const snapshot = new OfficeStore(root, { quota: false, now: () => Date.parse(stamp) }).snapshot();
  assert.equal(snapshot.pendingAlerts.stagedCommands.length, 20);
  assert.ok(snapshot.pendingAlerts.stagedCommands.every(c => c.taskId === 'commands' && !c.copyCmd && !c.notify));
  assert.equal(snapshot.pendingAlerts.handoffs.length, 20);
  const byId = Object.fromEntries(snapshot.workbench.current.map((row) => [row.taskId, row]));
  assert.equal(byId.commands.stagedCommands, 23);
  assert.equal(byId.commands.ready, true);
  assert.equal(byId.commands.attention, false);
  assert.equal(byId.handoff.handoffPending, true);
  assert.equal(byId.handoff.attention, true);
  assert.equal(byId.stale.stagedCommands, 0);
  assert.equal(byId.stale.attention, false);
  assert.equal(byId.mirror.hasPendingCommands, true);
  assert.equal(byId.mirror.handoffPending, true);
  assert.equal(snapshot.workbench.totals.commands, 23);
  assert.equal(snapshot.workbench.totals.open, 2, 'commands alone stay ready, two handoffs move to attention');
});

test('workbench quick links, action badges and project deliveries share state across mounts', () => {
  const doc = { activeElement: null };
  const scrolled = [];
  class Node {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.handlers = {};
      this.className = '';
      this.style = {};
      this.ownerDocument = doc;
      this.classList = { add: (value) => { this.className += ' ' + value; } };
    }
    appendChild(el) { el.parent = this; this.children.push(el); return el; }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key]; }
    addEventListener(name, callback) { this.handlers[name] = callback; }
    click() { this.handlers.click?.({}); }
    remove() { this.parent.children = this.parent.children.filter((el) => el !== this); }
    replaceChildren() { this.children = []; }
    contains(el) { return Boolean(el && this.find((node) => node === el)); }
    matchesClass(name) { return this.className.split(/\s+/).includes(name); }
    find(predicate) { return this.walk(predicate)[0]; }
    walk(predicate) {
      return this.children.flatMap((child) => [
        ...(predicate(child) ? [child] : []), ...child.walk(predicate),
      ]);
    }
    querySelector(selector) {
      if (selector.startsWith('.')) return this.find((el) => el.matchesClass(selector.slice(1)));
      return this.find((el) => selector === '[data-ad-focus="' + el.dataset.adFocus + '"]');
    }
    querySelectorAll(selector) {
      assert.equal(selector, '[data-ad-focus]');
      return this.walk((el) => el.dataset.adFocus);
    }
    focus() { doc.activeElement = this; }
    scrollIntoView(options) { scrolled.push([this.className, options.behavior]); }
  }
  doc.createElement = (tag) => new Node(tag);
  const { createWorkbenchChild } = require('../.obsidian/plugins/deck-office/workbench.js');
  const now = Date.now();
  const entry = (folder, code, status, age = 0) => ({
    file: folder + '/' + code + '.md',
    data: { code, task_id: code, status, agent: 'codex', updated_at: new Date(now - age * 3600000).toISOString() },
  });
  const entries = [
    entry('Projects/Project', 'ad-blocked', 'blocked'),
    entry('Projects/Project', 'ad-review', 'completed'),
    entry('Inbox', 'ad-command', 'in_progress'),
    entry('Inbox', 'ad-handoff', 'async'),
    entry('Projects/Project', 'ad-gpu', 'async'),
    entry('Projects/Later', 'ad-backlog', 'open', 25),
    entry('Projects/Project', 'ad-defer', 'deferred'),
    ...Array.from({ length: 10 }, (_, i) => entry('Projects/Project', 'ad-r' + i, 'closed', i + 1)),
    entry('Inbox', 'ad-inbox-delivered', 'closed', 24),
  ];
  delete entries.find(entry => entry.data.code === 'ad-gpu').data.agent;
  const snapshot = {
    lang: 'en',
    workbench: buildWorkbench({
      entries, now, inbox: 'Inbox', taskCode: (code) => code, timestamp: Date.parse,
      pendingAlerts: {
        stagedCommands: [{ taskId: 'ad-command' }, { taskId: 'ad-command' }, { taskId: 'ad-blocked' }, { taskId: 'ad-review' }],
        handoffs: [{ taskId: 'ad-handoff' }],
      },
      stagedCount: 4,
    }),
  };
  assert.equal(snapshot.workbench.recent.length, 11, 'snapshot keeps deliveries beyond the global display limit');
  const focusedProjects = [];
  const plugin = { lang: 'en', subscribe: (fn) => { fn(snapshot); return () => {}; },
    openAgentDeckGraph: (options) => focusedProjects.push(options) };
  const Child = createWorkbenchChild(class { constructor(container) { this.containerEl = container; } }, () => {}, class {});
  const mount = () => {
    const instance = new Child(new Node('div'), plugin, 'Dashboard.md');
    instance.onload();
    return instance;
  };
  let board = mount();
  const find = (key) => board.root.querySelector('[data-ad-focus="' + key + '"]');
  const press = (key) => find(key).click();
  const count = () => find('total:delivered').children[0].textContent;
  const recent = () => board.root.find((el) => el.dataset.list === 'recent');
  const badges = () => board.root.walk((el) => el.matchesClass('ad-wb-task-tag')).map((el) => el.textContent);
  assert.equal(count(), 11);
  assert.equal(recent(), undefined);
  press('scope:history');
  press('filter:deferred');
  assert.equal(find('scope:history').getAttribute('aria-pressed'), 'true');
  assert.equal(find('filter:deferred').getAttribute('aria-pressed'), 'true');
  assert.ok(find('filter:history'));
  press('filter:recent');
  assert.equal(recent().children.length, 9);
  press('more-deliveries');
  assert.equal(recent().children.length, 11);
  assert.equal(find('more-deliveries'), undefined);
  press('scope:current');
  assert.equal(recent(), undefined);
  assert.equal(find('total:commands'), undefined, 'commands are shown on their own cards');
  assert.equal(find('total:open').children[0].textContent, 1);
  const statusOrder = ['open', 'in_progress', 'async', 'attention'];
  assert.equal(find('scope:deferred'), undefined);
  assert.deepEqual(board.root.querySelector('.ad-wb-filters').children.map((el) => el.dataset.adFocus),
    ['all', ...statusOrder].map((key) => 'filter:' + key));
  assert.deepEqual(board.root.querySelector('.ad-wb-totals').children.map((el) => el.dataset.adFocus),
    [...statusOrder, 'delivered'].map((key) => 'total:' + key));
  assert.deepEqual(badges().sort(), ['Awaiting acceptance', 'Blocked', 'Cmd 1', 'Cmd 2', 'External', 'Handoff'],
    'completed review cards do not advertise historical commands');
  for (const key of statusOrder) {
    press('total:' + key);
    assert.equal(find('filter:' + key).getAttribute('aria-pressed'), 'true');
    assert.equal(find('total:' + key).getAttribute('aria-pressed'), 'true');
    if (key === 'open') {
      assert.equal(find('group:Later').getAttribute('aria-expanded'), 'true');
      assert.deepEqual(badges(), []);
    }
    press('total:' + key);
    assert.equal(find('filter:all').getAttribute('aria-pressed'), 'true');
  }
  assert.equal(find('group:Later').getAttribute('aria-expanded'), 'false');
  press('group:Later');
  assert.equal(find('group:Later').getAttribute('aria-expanded'), 'true');
  press('project:' + INBOX_FILTER_KEY);
  press('total:attention');
  assert.deepEqual(badges(), ['Handoff'], 'a staged command alone does not require review');
  assert.equal(find('total:open').children[0].textContent, 0, 'Inbox has no tasks waiting to start');
  assert.equal(find('total:delivered').children[0].textContent, 1);
  press('filter:open');
  press('total:delivered');
  assert.equal(find('filter:recent').getAttribute('aria-pressed'), 'true');
  assert.equal(find('filter:open'), undefined);
  assert.deepEqual(scrolled.slice(0, -1), Array.from({ length: 6 }, () => ['ad-wb-heading ad-wb-current ad-wb-scopes', 'smooth']));
  assert.deepEqual(scrolled.at(-1), ['ad-wb-heading ad-wb-current ad-wb-scopes', 'smooth']);
  assert.equal(count(), 1);
  assert.equal(recent().children.length, 1);
  assert.ok(recent());
  press('graph:' + INBOX_FILTER_KEY);
  assert.deepEqual(focusedProjects, [{ project: '__inbox__' }]);
  board.onunload();
  board = mount();
  assert.equal(find('project:' + INBOX_FILTER_KEY).getAttribute('aria-pressed'), 'true');
  assert.equal(find('filter:recent').getAttribute('aria-pressed'), 'true');
  assert.ok(recent());
  assert.equal(count(), 1);
  press('clear');
  press('scope:current');
  assert.equal(find('filter:open').getAttribute('aria-pressed'), 'true');
  press('filter:all');
  assert.equal(find('group:Later').getAttribute('aria-expanded'), 'true', 'manual group expansion survives remount');
  press('project:Project');
  assert.equal(find('total:open').children[0].textContent, 0);
  assert.equal(find('total:attention').children[0].textContent, 2);
  press('clear-total');
  assert.equal(find('total:open').children[0].textContent, 1);
  board.onunload();
});

test('project hubs and sub hubs stay out of current rows, counts and staged alerts while a leaf counts', () => {
  const now = Date.parse('2026-12-12T00:00:00Z');
  const stamp = new Date(now - 3600000).toISOString();
  const entry = (file, data) => ({ file, data: { updated_at: stamp, ...data } });
  const entries = [
    entry('Projects/Alpha/Alpha.md', {
      ad_type: 'project_hub', project: 'Alpha', task_id: 'hub-alpha', code: 'ad-al.0', status: 'in_progress',
    }),
    entry('Projects/Alpha/ad-al.1_Sub Hub.md', {
      ad_type: 'sub_hub', project: 'Alpha', task_id: 'sub-active', code: 'ad-al.1', status: 'in_progress',
    }),
    entry('Projects/Alpha/ad-al.2_Archived Hub.md', {
      ad_type: 'sub_hub', project: 'Alpha', task_id: 'sub-archived', code: 'ad-al.2', status: 'archived',
    }),
    entry('Projects/Alpha/ad-al.3_Leaf.md', {
      project: 'Alpha', task_id: 'leaf-1', code: 'ad-al.3', status: 'in_progress', title: 'Leaf task',
    }),
  ];
  const snapshot = buildWorkbench({
    entries, now, inbox: 'Inbox', taskCode: (code) => code, timestamp: Date.parse,
    pendingAlerts: {
      stagedCommands: [{ taskId: 'sub-active' }, { taskId: 'hub-alpha' }, { taskId: 'leaf-1' }],
      handoffs: [{ taskId: 'hub-alpha' }, { code: 'ad-al.2' }],
    },
    stagedByTask: [
      { taskId: 'hub-alpha', count: 1 }, { taskId: 'sub-active', count: 2 }, { taskId: 'leaf-1', count: 1 },
    ],
    stagedCount: 4,
  });
  assert.deepEqual(snapshot.current.map(({ code }) => code), ['ad-al.3']);
  assert.deepEqual(snapshot.current.map(({ taskId }) => taskId), ['leaf-1']);
  const alpha = snapshot.projects.find(({ name }) => name === 'Alpha');
  assert.equal(alpha.hub, 'Projects/Alpha/Alpha.md');
  assert.deepEqual(alpha.counts, {
    in_progress: 1, async: 0, open: 0, blocked: 0, deferred: 0, completed: 0, attention: 0, delivered: 0,
  });
  assert.equal(alpha.current, 1);
  assert.deepEqual(snapshot.totals, { ...alpha.counts, open: 0, commands: 1 });
  assert.equal(snapshot.current[0].stagedCommands, 1);
  assert.equal(snapshot.current[0].ready, false);
});

test('directory preserves distinct review and decision reasons even before the reader starts', () => {
  const hub = directoryHub('A',null,'active');
  const notes = [hub, directoryCard('failed','A','completed',{review_status:'failed'}),
    directoryCard('pending','A','completed',{review_status:'pending'}),
    directoryCard('decision','A','blocked',{needs_decision:true})];
  for (const rows of [directoryModel(directoryRoot,notes).rows[0].children, directoryModel(hub.meta,notes).rows]) {
    assert.deepEqual(Object.fromEntries(rows.map(r=>[r.code,r.reason])),
      {failed:'review_failed',pending:'acceptance',decision:'decision'});
  }
});

test('directory reserves hidden child width and keeps full copy and distinct tails', () => {
  const root = createDirectoryDom().createElement('div');
  const children = ['1','12','13'].map(n => ({ code:'ad-course.1.3.' + n, group:'attention', reason:'decision' }));
  renderDirectory(root, [{code:'ad-x', coordinator:true, group:'active', children}]);
  assert.equal(root.style['--ad-dir-columns'], '16');
  root.find(el => el.matchesClass('ad-directory-toggle')).click();
  assert.equal(root.style['--ad-dir-columns'], '16');
  const lines = root.walk(el => el.matchesClass('is-nested'));
  assert.deepEqual(lines.map(el => el.dataset.reason), ['decision','decision','decision']);
  const chips = lines.map(line => line.children[2]);
  assert.deepEqual(chips.map(el => el.children[1].textContent), ['.3.1','.3.12','.3.13']);
  chips.forEach((chip, i) => {
    assert.equal(chip.dataset.adCopy, children[i].code);
    assert.equal(chip.children.map(c => c.textContent).join(''), children[i].code);
    assert.ok(chip.title.endsWith(children[i].code));
  });
  renderDirectory(root, [{code:'ad-super-long-course.1.2.3.4.5'}]);
  assert.equal(root.style['--ad-dir-columns'], '22');
});

test('workbench renders interactive quick-close and status select controls when plugin supports changeCardStatus', async () => {
  const doc = { activeElement: null };
  const notices = [];
  class Node {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.handlers = {};
      this.className = '';
      this.style = {};
      this.value = '';
      this.disabled = false;
      this.selected = false;
      this.ownerDocument = doc;
      this.classList = {
        add: (value) => { this.className = (this.className + ' ' + value).trim(); },
        remove: (value) => {
          this.className = this.className.split(/\s+/).filter((c) => c && c !== value).join(' ');
        },
      };
    }
    get options() { return this.children; }
    appendChild(el) { el.parent = this; this.children.push(el); return el; }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key]; }
    addEventListener(name, callback) { this.handlers[name] = callback; }
    click(evt = {}) { this.handlers.click?.({ stopPropagation() {}, preventDefault() {}, target: this, ...evt }); }
    remove() { this.parent.children = this.parent.children.filter((el) => el !== this); }
    replaceChildren() { this.children = []; }
    contains(el) { return Boolean(el && this.find((node) => node === el)); }
    closest(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : '';
      let cur = this;
      while (cur) {
        if (cls ? cur.matchesClass(cls) : cur.tagName.toLowerCase() === selector.toLowerCase()) return cur;
        cur = cur.parent;
      }
      return null;
    }
    matchesClass(name) { return this.className.split(/\s+/).includes(name); }
    find(predicate) { return this.walk(predicate)[0]; }
    walk(predicate) {
      return this.children.flatMap((child) => [
        ...(predicate(child) ? [child] : []), ...child.walk(predicate),
      ]);
    }
    querySelector(selector) {
      if (selector.startsWith('.')) return this.find((el) => el.matchesClass(selector.slice(1)));
      return this.find((el) => selector === '[data-ad-focus="' + el.dataset.adFocus + '"]');
    }
    querySelectorAll(selector) {
      return this.walk((el) => selector === '[data-ad-focus]' ? el.dataset.adFocus : el.matchesClass(selector.replace(/^\./, '')));
    }
    focus() { doc.activeElement = this; }
    scrollIntoView() {}
  }
  doc.createElement = (tag) => new Node(tag);
  const cardActions = require('../.obsidian/plugins/deck-office/card-actions.cjs');
  const { createWorkbenchChild } = require('../.obsidian/plugins/deck-office/workbench.js');

  const calls = [];
  const navigated = [];
  const now = Date.now();
  const entries = [
    {
      file: 'Projects/Project/ad-rev.1.md',
      data: { code: 'ad-rev.1', task_id: 'rev-1', status: 'completed', title: 'Review me', updated_at: new Date(now - 1000).toISOString() },
    },
    {
      file: 'Projects/Project/ad-run.1.md',
      data: { code: 'ad-run.1', task_id: 'run-1', status: 'in_progress', title: 'Running task', updated_at: new Date(now - 2000).toISOString() },
    },
  ];
  const snapshot = {
    lang: 'en',
    workbench: buildWorkbench({
      entries, now, inbox: 'Inbox', taskCode: (c) => c, timestamp: Date.parse,
      pendingAlerts: { stagedCommands: [], handoffs: [] }, stagedCount: 0,
    }),
  };
  const plugin = {
    lang: 'en',
    cardActions,
    subscribe: (fn) => { fn(snapshot); return () => {}; },
    openAgentDeckGraph: () => {},
    changeCardStatus: async (file, targetStatus) => {
      calls.push([file, targetStatus]);
      return { changed: true, oldStatus: 'completed', newStatus: targetStatus };
    },
  };
  const openLink = (file) => navigated.push(file);
  class NoticeMock { constructor(msg, ms) { notices.push([msg, ms]); } }
  const Child = createWorkbenchChild(class {
    constructor(container) { this.containerEl = container; this.app = { workspace: { openLinkText: openLink } }; }
  }, () => {}, NoticeMock);
  const board = new Child(new Node('div'), plugin, 'Dashboard.md');
  board.openLink = openLink;
  board.onload();

  const rows = board.root.walk((el) => el.matchesClass('ad-wb-row'));
  assert.equal(rows.length, 2);
  const reviewRow = rows.find((r) => r.querySelector('.ad-wb-task-title')?.textContent === 'Review me');
  const runRow = rows.find((r) => r.querySelector('.ad-wb-task-title')?.textContent === 'Running task');
  assert.ok(reviewRow && runRow);

  const quickClose = reviewRow.querySelector('.ad-wb-quick-close');
  assert.ok(quickClose, 'completed row renders .ad-wb-quick-close button');
  assert.equal(runRow.querySelector('.ad-wb-quick-close'), undefined, 'in_progress row omits quick-close');

  let stopped = false;
  let prevented = false;
  await quickClose.handlers.click({
    stopPropagation() { stopped = true; },
    preventDefault() { prevented = true; },
    target: quickClose,
  });
  assert.equal(stopped, true);
  assert.equal(prevented, true);
  assert.deepEqual(navigated, [], 'quick-close click must not trigger row navigation');
  assert.deepEqual(calls[0], ['Projects/Project/ad-rev.1.md', 'closed']);

  const select = reviewRow.querySelector('.ad-wb-status-select');
  assert.ok(select, 'row renders .ad-wb-status-select');
  assert.deepEqual(
    select.options.map((o) => o.value),
    cardActions.statusOptionsForCard('task', 'en').map((o) => o.value),
  );
  select.value = 'deferred';
  await select.handlers.change({ stopPropagation() {}, target: select });
  assert.deepEqual(calls[1], ['Projects/Project/ad-rev.1.md', 'deferred']);
  assert.deepEqual(navigated, [], 'status select change must not trigger row navigation');
  board.onunload();
});

