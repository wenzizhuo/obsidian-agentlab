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

test('workbench reader shares project and current status counts and keeps quiet project links', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-workbench-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.parse('2026-12-10T16:30:00Z');
  const write = (relative, props) => {
    const filename = path.join(root, relative);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, ['---', ...Object.entries(props).map(([key, value]) =>
      key + ': ' + JSON.stringify(value)), '---', ''].join('\n'));
  };
  write('Projects/Busy/Busy.md', { ad_type: 'project_hub', project: 'Busy' });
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
  });
  assert.deepEqual(snapshot.groups, [
    { name: 'Zeta Running', collapsed: false }, { name: 'Next Review', collapsed: false },
    { name: 'Still External', collapsed: false }, { name: 'Review Without Property', collapsed: false },
    { name: INBOX_FILTER_KEY, collapsed: false },
    { name: 'Alpha Backlog', collapsed: false }, { name: 'Exact 24h', collapsed: false },
    { name: 'Stale Ready', collapsed: true }, { name: 'Attention Ready', collapsed: false },
    { name: 'Deferred Only', collapsed: false },
  ]);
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
  assert.deepEqual(month.totals, { calls: 3, completed: 3, first: 1, observed: 2, input: 300, cached: 180, output: 60, outputs: 3 });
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
  assert.equal(snapshot.workbench.totals.open, 4, 'a ready card with commands counts once');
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
    entry('Projects/Later', 'ad-backlog', 'open', 25),
    entry('Projects/Project', 'ad-defer', 'deferred'),
    ...Array.from({ length: 10 }, (_, i) => entry('Projects/Project', 'ad-r' + i, 'closed', i + 1)),
    entry('Inbox', 'ad-inbox-delivered', 'closed', 24),
  ];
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
  const count = () => board.root.querySelector('.ad-wb-recent-count').textContent;
  const recent = () => board.root.find((el) => el.dataset.list === 'recent');
  const badges = () => board.root.walk((el) => el.matchesClass('ad-wb-task-tag')).map((el) => el.textContent);
  assert.equal(count(), 11);
  assert.equal(recent().children.length, 8);
  assert.ok(recent().hidden);
  assert.equal(find('total:commands'), undefined, 'commands are folded into Ready');
  assert.equal(find('total:open').children[0].textContent, 4);
  const statusOrder = ['open', 'in_progress', 'async', 'attention', 'deferred'];
  assert.deepEqual(board.root.querySelector('.ad-wb-filters').children.map((el) => el.dataset.adFocus),
    ['all', ...statusOrder].map((key) => 'filter:' + key));
  assert.deepEqual(board.root.querySelector('.ad-wb-totals').children.map((el) => el.dataset.adFocus),
    [...statusOrder, 'delivered'].map((key) => 'total:' + key));
  assert.deepEqual(badges().sort(), ['Blocked', 'Cmd 2', 'Handoff', 'In Review']);
  for (const key of statusOrder) {
    press('total:' + key);
    assert.equal(find('filter:' + key).getAttribute('aria-pressed'), 'true');
    assert.equal(find('total:' + key).getAttribute('aria-pressed'), 'true');
    press('total:' + key);
    assert.equal(find('filter:all').getAttribute('aria-pressed'), 'true');
  }
  press('group:Later');
  assert.equal(find('group:Later').getAttribute('aria-expanded'), 'true');
  press('project:' + INBOX_FILTER_KEY);
  press('total:attention');
  assert.deepEqual(badges(), ['Handoff'], 'a staged command alone belongs to Ready');
  press('total:open');
  press('total:delivered');
  assert.equal(find('filter:open').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(badges(), ['Cmd 2']);
  assert.deepEqual(scrolled, [['ad-wb-heading ad-wb-recent', 'smooth']]);
  assert.equal(count(), 1);
  assert.equal(recent().children.length, 1);
  assert.equal(recent().hidden, false);
  press('graph:' + INBOX_FILTER_KEY);
  assert.deepEqual(focusedProjects, [{ project: '__inbox__' }]);
  board.onunload();
  board = mount();
  assert.equal(find('project:' + INBOX_FILTER_KEY).getAttribute('aria-pressed'), 'true');
  assert.equal(find('filter:open').getAttribute('aria-pressed'), 'true');
  assert.equal(recent().hidden, false);
  assert.equal(count(), 1);
  press('clear');
  press('filter:all');
  assert.equal(find('group:Later').getAttribute('aria-expanded'), 'true', 'manual group expansion survives remount');
  board.onunload();
});
