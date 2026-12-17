'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  crypto = require('node:crypto');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const {
  OfficeStore,
  LogTail,
  readTaskRows,
  TAIL,
  geminiActivity,
  logActionLabel,
  elapsedLabel,
  displayMode,
  detectLang,
} = require('../.obsidian/plugins/deck-office/reader.cjs');

async function officeView(snapshot, pluginExtra = {}) {
  const doc = { createElement: (tag) => ({
    tag,
    ownerDocument: doc,
    dataset: {},
    style: {},
    children: [],
    classList: { add() {} },
    setAttribute(name, val) { this.attrs = this.attrs || {}; this.attrs[name] = val; },
    querySelector() { return null; },
    append(...items) { this.children.push(...items); },
    replaceChildren() { this.children = []; },
    showModal() { this.open = true; }
  }) };
  const obsidian = { Plugin: class {}, ItemView: class {}, setIcon() {} };
  const file = path.join(__dirname, '../.obsidian/plugins/deck-office/main.js');
  const OfficeView = vm.runInNewContext(fs.readFileSync(file, 'utf8') + '\nOfficeView;', {
    module: { exports: {} },
    require: id => id === 'obsidian' ? obsidian : require(id)
  }, { filename: file });
  const view = new OfficeView(null, {
    art: {
      OfficeCanvas: class { update() {} },
      portrait: () => doc.createElement('canvas'),
      parallelLabel() {},
      updateParallelBadge() {}
    },
    subscribe: update => update(snapshot),
    ...pluginExtra
  });
  view.containerEl = doc.createElement('div');
  view.contentEl = doc.createElement('div');
  await view.onOpen();
  return view;
}

function child(element, className) {
  return element.children.find(e => e.className === className);
}
function cardQuota(card) {
  return child(card, 'ad-agent-quota')?.textContent;
}
function detailFields(view, key) {
  view.showActor(key);
  const panel = child(view.details, 'ad-panel');
  const fields = {};
  const collect = (el) => {
    if (!el) return;
    if (el.dataset?.field) fields[el.dataset.field] = el.dataset.value ?? el.textContent;
    for (const c of el.children || []) collect(c);
  };
  collect(child(panel, 'ad-quota-hero'));
  const dl = child(panel, 'ad-fields');
  if (dl) {
    const rows = dl.children;
    for (let i = 0; i < rows.length; i += 2) fields[rows[i].textContent] = rows[i + 1].textContent;
  }
  return fields;
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-office-test-'));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    fs.rmSync(root, { recursive: true, force: true });
  });
  const rel = '其他任务/并发核对';
  const dir = path.join(root, rel),
    raw = path.join(root, '.agentdeck/raw', rel);
  const sqlDir = path.join(root, '.agentdeck/state');
  for (const p of [dir, raw, sqlDir]) fs.mkdirSync(p, { recursive: true });
  const file = path.join(sqlDir, 'agentdeck.db');
  const store = new OfficeStore(root, { quota: false });
  t.after(() => store.close());
  function summary(status = 'in_progress', review = 'pending') {
    fs.writeFileSync(
      path.join(dir, '断点摘要.md'),
      '---\ntitle: 中文核对\nstatus: ' + status + '\nreview_status: ' + review + '\n---\n'
    );
  }
  function run(state, extra = {}) {
    const r = {
      agent: 'codex',
      round: 1,
      run_id: 'one',
      pid: process.pid,
      sender: 'Gemini',
      started_at: new Date().toISOString(),
      state,
      ...extra
    };
    fs.writeFileSync(path.join(raw, r.run_id + '.run.json'), JSON.stringify(r));
    return r;
  }
  function db(liveWorker = false) {
    const db = new DatabaseSync(file);
    db.exec(
      'CREATE TABLE tasks(id TEXT PRIMARY KEY, agent TEXT, status TEXT, title TEXT, updated_at TEXT, changed_files_json TEXT, mirror_path TEXT)'
    );
    db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?)').run(
      'old',
      'codex',
      'completed',
      '已完成',
      new Date().toISOString(),
      '[]',
      null
    );
    if (liveWorker) db.exec(`ALTER TABLE tasks ADD COLUMN worker_pid INTEGER DEFAULT ${process.pid}`);
    return db;
  }
  return { root, dir, raw, file, sqlDir, summary, run, store, db };
}
function writeSelfManagedCard(root, id, agent, status = 'in_progress') {
  const card = `其他任务/${id}.md`;
  fs.writeFileSync(path.join(root, card),
    `---\nsource: python\ntask_id: ${id}\nraw_key: by-id/${id}\nagent: ${agent}\nstatus: ${status}\ntitle: ${id}\n---\n`);
  return card;
}
function addExecutionRun(root, taskId, agent, options = {}) {
  const dir = path.join(root, '.agentdeck/state');
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'agentdeck.db'));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, agent TEXT, status TEXT, title TEXT, updated_at TEXT,
      changed_files_json TEXT, mirror_path TEXT
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, agent TEXT NOT NULL,
      model TEXT, effort TEXT, resumed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
      usage_json TEXT, started_at TEXT NOT NULL, finished_at TEXT
    )`);
    const cols = new Set(db.prepare('PRAGMA table_info(task_runs)').all().map(row => row.name));
    for (const [name, definition] of [
      ['execution_kind', 'TEXT'], ['session_id', 'TEXT'], ['last_activity_at', 'TEXT'],
    ]) {
      if (!cols.has(name)) db.exec(`ALTER TABLE task_runs ADD COLUMN ${name} ${definition}`);
    }
    const now = options.now || new Date().toISOString();
    const insert = db.prepare(`INSERT INTO task_runs
      (task_id, agent, model, effort, status, started_at, execution_kind, session_id, last_activity_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const count = Math.max(1, Number(options.count) || 1);
    for (let i = 0; i < count; i += 1) {
      insert.run(
        taskId, agent, options.model || null, options.effort || null,
        options.status || 'running', now, options.kind || 'interactive',
        options.sessionId || `session-${taskId}-${i}`, options.lastActivityAt || now,
      );
    }
  } finally {
    db.close();
  }
}
function directoryState(base) {
  return Object.fromEntries(
    fs.readdirSync(base).map((name) => {
      const f = path.join(base, name),
        s = fs.statSync(f, { bigint: true });
      return [
        name,
        [
          s.size.toString(),
          s.mtimeNs.toString(),
          crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')
        ]
      ];
    })
  );
}
test('SQL 已完成与 Python 正运行同时出现，指导方在工位，数字分卷可打开', (t) => {
  const f = fixture(t),
    db = f.db();
  db.close();
  f.summary();
  fs.writeFileSync(path.join(f.dir, '交互记录-02.md'), '第二卷');
  f.run('running', { transcript: 'D:/已移动/交互记录-02.md' });
  const { actors, tasks } = f.store.snapshot();
  assert.equal(tasks.length, 2);
  assert.deepEqual(actors.map(a => a.name), ['gemini','codex','claude','dsh']);
  const a = actors.find((a) => a.agent === 'codex');
  assert.equal(a.mode, 'work');
  assert.equal(a.zone, 'work');
  assert.equal(a.task.sender, 'Gemini');
  assert.match(a.task.transcript, /交互记录-02.md$/);
  const guide = actors.find(a => a.agent === 'gemini');
  assert.deepEqual([guide.zone, guide.mode, guide.label], ['work', 'work', '指导中']);
  assert.deepEqual(guide.coachingTargets, ['codex']);
  assert.deepEqual(a.coachingTargets, []);
  assert.equal(guide.task, a.task);
});
test('仅运行中在工位指导，排队或启动中不占工位，完成待复核时解除挂载，关闭后回休息区', t => {
  const f = fixture(t);
  f.summary();
  for (const state of ['queued', 'starting']) {
    f.run(state);
    const { actors } = f.store.snapshot();
    const [guide, executor] = actors;
    assert.equal(executor.zone, 'lounge', state);
    assert.equal(executor.workload.running, 0, state);
    assert.equal(executor.workload.parallel, 0, state);
    assert.equal(guide.zone, 'lounge', state);
  }
  f.run('running');
  const { actors, tasks } = f.store.snapshot();
  const [guide, executor] = actors;
  assert.equal(executor.zone, 'work');
  assert.equal(executor.label, '工作中');
  assert.deepEqual([guide.zone, guide.mode, guide.label, guide.meeting], ['work', 'work', '指导中', null]);
  assert.deepEqual(guide.coachingTargets, ['codex']);
  assert.ok(executor.task.card);
  assert.equal(guide.task, tasks[0]);
  assert.deepEqual(guide.tasks, [executor.task]);
  f.run('completed');
  let snapshot = f.store.snapshot();
  assert.deepEqual([snapshot.actors[1].mode, snapshot.actors[0].mode], ['idle', 'idle']);
  assert.deepEqual([snapshot.actors[1].zone, snapshot.actors[0].zone], ['lounge', 'lounge']);
  assert.equal(snapshot.actors[0].task, snapshot.actors[1].task);
  assert.deepEqual(snapshot.actors[0].coachingTargets, []);
  f.summary('closed');
  snapshot = f.store.snapshot();
  assert.deepEqual([snapshot.actors[1].zone, snapshot.actors[0].zone], ['lounge', 'lounge']);
  assert.equal(snapshot.actors[0].task, null);
});
test('明确会商和运行中请求协助优先于指导，自派任务保持单人工作', t => {
  const f = fixture(t);
  f.summary();
  for (const [state, label] of [['active', '协同中'], ['needs_help', '需协助']]) {
    f.run('running', { collaboration_state: state });
    const { actors } = f.store.snapshot();
    for (const actor of [actors[1], actors[0]]) {
      assert.deepEqual([actor.zone, actor.label], ['meeting', label]);
    }
  }
  f.run('running', { sender: ' Codex ' });
  const { actors } = f.store.snapshot();
  assert.deepEqual([actors[1].zone, actors[1].label], ['work', '工作中']);
  assert.equal(actors[0].zone, 'lounge');
});
test('只读完成待审解除双方挂载，通过或关闭后休息，旧轮次不重复占位', (t) => {
  const f = fixture(t);
  f.summary();
  f.run('failed');
  f.run('completed', { run_id: 'two', round: 2, permission: 'read-only' });
  const actor = () => f.store.snapshot().actors.find((a) => a.agent === 'codex');
  const gemini = () => f.store.snapshot().actors.find(a => a.agent === 'gemini');
  assert.equal(actor().mode, 'idle');
  assert.equal(actor().zone, 'lounge');
  assert.deepEqual(gemini().meeting, actor().meeting);
  f.summary('in_progress', 'passed');
  assert.equal(actor().mode, 'idle');
  assert.equal(gemini().zone, 'lounge');
  f.summary('closed', 'pending');
  assert.equal(actor().mode, 'idle');
});
test('明确阻塞与改派进入会议区，终止异常保留需要处理状态', (t) => {
  const f = fixture(t);
  f.summary('blocked');
  f.run('completed');
  const mode = () => f.store.snapshot().actors.find((a) => a.agent === 'codex').mode;
  assert.equal(mode(), 'needs');
  assert.equal(f.store.snapshot().actors[1].zone, 'meeting');
  f.summary();
  for (const state of ['failed', 'timed_out', 'interrupted', 'launch_failed', 'needs_reassignment']) {
    f.run(state);
    assert.equal(mode(), 'needs', state);
    assert.equal(f.store.snapshot().actors[1].zone, state === 'needs_reassignment' ? 'meeting' : 'lounge');
  }
  f.run('starting');
  assert.equal(mode(), 'idle');
});
test('同一执行端的并行任务汇到同一工位', (t) => {
  const f = fixture(t);
  f.summary();
  f.run('running', { agent: 'claude', model: 'DeepSeek-V3' });
  const other = path.join(f.root, '.agentdeck/raw/项目/DQ/独立轮次');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(
    path.join(other, 'two.run.json'),
    JSON.stringify({ agent: 'claude', model: 'DeepSeek-X', pid: process.pid, state: 'running', run_id: 'two', round: 1 })
  );
  const actors = f.store.snapshot().actors.filter((a) => a.agent === 'claude');
  assert.equal(actors.length, 1);
  assert.equal(actors[0].tasks.length, 2);
  assert.deepEqual(actors[0].workload,
    { parallel: 2, running: 2, queued: 0, coaching: 0, attention: 0, active: 2 });
  assert.equal(actors[0].activeTasks.length, 2);
  assert.equal(actors[0].zone, 'work');
});
test('同一执行端的 Python 与 ShareLane 独立任务分别计数，运行任务先于新排队任务', t => {
  const f = fixture(t), db = f.db(true);
  try {
    db.exec("UPDATE tasks SET status='running'");
    f.run('running');
    let codex = f.store.snapshot().actors[1];
    assert.deepEqual(codex.workload,
      { parallel: 2, running: 2, queued: 0, coaching: 0, attention: 0, active: 2 });
    assert.deepEqual(new Set(codex.activeTasks.map(task => task.source)), new Set(['python', 'database']));
    assert.ok(codex.activeTasks.every(task => task.role === 'executor' && task.status === 'running'));
    db.prepare("INSERT INTO tasks(id,agent,status,title,updated_at) VALUES (?,?,?,?,?)")
      .run('new', 'codex', 'queued', '待开始', '2099-01-01T00:00:00Z');
    codex = f.store.snapshot().actors[1];
    assert.deepEqual(codex.activeTasks.map(task => task.status), ['running', 'running']);
    assert.deepEqual(codex.workload,
      { parallel: 2, running: 2, queued: 0, coaching: 0, attention: 0, active: 2 });
    assert.equal(codex.zone, 'work');
  } finally { db.close(); }
});
test('指导方保留两个执行端的指导任务，自身执行也计入并行负荷', t => {
  const f = fixture(t), db = f.db(true);
  try {
    db.exec("ALTER TABLE tasks ADD COLUMN caller_agent TEXT; UPDATE tasks SET agent='claude', status='running', caller_agent='antigravity'");
    f.run('running');
    const snapshot = () => f.store.snapshot().actors.find(a => a.agent === 'gemini');
    let guide = snapshot();
    assert.deepEqual(guide.workload,
      { parallel: 0, running: 0, queued: 0, coaching: 2, attention: 0, active: 2 });
    assert.deepEqual(new Set(guide.activeTasks.map(task => task.agent)), new Set(['codex', 'claude']));
    assert.deepEqual(guide.coachingTargets, ['codex', 'claude']);
    assert.ok(guide.activeTasks.every(task => task.role === 'coach' && task.status === 'coaching'));
    assert.deepEqual(guide.tasks.map(task => task.id), guide.activeTasks.map(task => task.id));
    db.prepare("INSERT INTO tasks(id,agent,status,title,updated_at) VALUES (?,?,?,?,?)")
      .run('own', 'antigravity', 'running', 'Gemini 自身任务', '2026-11-25T00:00:00Z');
    guide = snapshot();
    assert.deepEqual(guide.activeTasks.map(task => task.status), ['running', 'coaching', 'coaching']);
    assert.deepEqual(guide.workload,
      { parallel: 1, running: 1, queued: 0, coaching: 2, attention: 0, active: 3 });
    assert.equal(guide.task.id, 'sl:own');
    assert.deepEqual(guide.coachingTargets, ['codex', 'claude']);
    db.prepare("INSERT INTO tasks(id,agent,status,title,caller_agent,updated_at) VALUES (?,?,?,?,?,?)")
      .run('duplicate', 'codex', 'queued', '另一项 Codex 指导任务', 'antigravity', '2026-11-26T00:00:00Z');
    f.run('starting');
    assert.deepEqual(snapshot().coachingTargets, ['claude']);
  } finally { db.close(); }
});
test('不相关的旧卡待审同时保留，执行与指导结束后才进入会议，明确求助优先', t => {
  const f = fixture(t), db = f.db();
  try {
    db.exec("UPDATE tasks SET status='completed'");
    fs.writeFileSync(path.join(f.dir, '旧卡.md'),
      '---\nsource: sharelane\ntask_id: old\nreview_status: pending\nsender: Gemini\n---\n');
    f.run('running', { started_at: '2026-11-25T00:00:00Z' });
    let { actors } = f.store.snapshot();
    for (const [actor, status] of [[actors[1], 'running'], [actors[0], 'coaching']]) {
      assert.equal(actor.zone, 'work');
      assert.equal(actor.meeting, null);
      assert.equal(actor.workload.parallel, status === 'running' ? 1 : 0);
      assert.equal(actor.workload.attention, 0);
      assert.deepEqual(actor.activeTasks.map(task => task.status), [status]);
      assert.equal(actor.task.id, actor.activeTasks[0].id);
    }
    f.run('running', { collaboration_state: 'active' });
    ({ actors } = f.store.snapshot());
    assert.deepEqual([actors[1].meeting.kind, actors[0].meeting.kind], ['joint', 'joint']);
    f.run('running', { collaboration_state: 'needs_help' });
    ({ actors } = f.store.snapshot());
    assert.equal(actors[1].meeting.kind, 'needs');
    assert.equal(actors[1].workload.running, 1);
    assert.equal(actors[1].workload.attention, 1);
    assert.equal(actors[0].meeting.kind, 'needs');
    f.run('completed');
    ({ actors } = f.store.snapshot());
    assert.deepEqual([actors[1].meeting, actors[0].meeting], [null, null]);
    assert.equal(actors[1].task, null);
  } finally { db.close(); }
});
test('同一任务不同执行端的并行清单保留两个运行，互不借用工位', (t) => {
  const f = fixture(t);
  f.summary();
  f.run('running', { task_id:'joint' });
  f.run('running', { task_id:'joint', run_id:'peer', agent:'deepseek', round:2 });
  fs.writeFileSync(path.join(f.raw, 'one.jsonl'), '{"text":"codex"}\n');
  fs.writeFileSync(path.join(f.raw, 'peer.jsonl'), '{"text":"dsh"}\n');
  const {actors,tasks} = f.store.snapshot();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].runs.length, 2);
  assert.equal(actors[1].workload.parallel, 1);
  assert.equal(actors[3].workload.parallel, 1);
  assert.match(actors[1].activeTasks[0].log, /one\.jsonl$/);
  assert.match(actors[3].activeTasks[0].log, /peer\.jsonl$/);
  // Concurrent participation alone is not an explicit collaboration.
  assert.deepEqual(actors.filter(a => a.zone === 'meeting'), []);
  assert.equal(actors[1].zone, 'work');
  assert.equal(actors[3].zone, 'work');
  // The declared sender relationship still gives coaching, not a joint meeting.
  assert.equal(actors[0].zone, 'work');
  assert.equal(actors[0].label, '指导中');
  assert.equal(actors[2].zone, 'lounge');
});
test('同项目独立任务仍在工位，显式项目协作及父子任务才入席', (t) => {
  const f = fixture(t), db = f.db(true);
  db.exec("ALTER TABLE tasks ADD COLUMN project_name TEXT; ALTER TABLE tasks ADD COLUMN parent_id TEXT");
  db.exec("UPDATE tasks SET status='running', project_name='project', mirror_path='其他任务/联合核对.md'");
  db.prepare("INSERT INTO tasks(id,agent,status,title,updated_at,project_name,mirror_path) VALUES (?,?,?,?,?,?,?)")
    .run('peer', 'antigravity', 'running', '独立任务', new Date().toISOString(), 'project', '其他任务/并行核对.md');
  const write = (filename, id, collab) => fs.writeFileSync(path.join(f.root, '其他任务', filename),
    '---\nsource: sharelane\ntask_id: ' + id + '\ncollaboration_id: ' + collab + '\n---\n');
  const zones = () => f.store.snapshot().actors.map(a => a.zone);
  assert.deepEqual(zones(), ['work','work','lounge','lounge']);
  write('联合核对.md','old','same');
  write('并行核对.md','peer','same');
  assert.deepEqual(zones(), ['meeting','meeting','lounge','lounge']);
  write('并行核对.md','peer','different');
  db.exec("UPDATE tasks SET parent_id='old' WHERE id='peer'");
  assert.deepEqual(zones(), ['meeting','meeting','lounge','lounge']);
  db.close();
});
test('活动 WAL 读取已发布提交，源库、WAL、SHM 内容及时间戳不变', (t) => {
  const f = fixture(t),
    db = f.db(true);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE tasks SET status='running'");
    const before = directoryState(f.sqlDir);
    assert.ok(before['agentdeck.db-wal']);
    assert.ok(before['agentdeck.db-shm']);
    assert.equal(readTaskRows(f.file).rows[0].status, 'running');
    assert.deepEqual(directoryState(f.sqlDir), before);
    db.exec("UPDATE tasks SET status='completed'; PRAGMA wal_checkpoint(TRUNCATE)");
    assert.equal(readTaskRows(f.file).rows[0].status, 'completed');
  } finally {
    db.close();
  }
});
test('写事务未提交时读取上一次提交，写端立即完成提交', (t) => {
  const f = fixture(t),
    db = f.db(true);
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE tasks SET status='running'; BEGIN IMMEDIATE; UPDATE tasks SET status='paused'"
    );
    assert.equal(readTaskRows(f.file).rows[0].status, 'running');
    const begin = performance.now();
    db.exec('COMMIT');
    assert.ok(performance.now() - begin < 1000);
    assert.equal(readTaskRows(f.file).rows[0].status, 'paused');
  } finally {
    db.close();
  }
});
test('缺 SHM 的 WAL 副本也只取完整提交，保留半帧且不生成旁文件', (t) => {
  const f = fixture(t),
    db = f.db(),
    copy = path.join(f.root, '无索引副本');
  fs.mkdirSync(copy);
  const p = path.join(copy, 'agentdeck.db');
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE tasks SET title='最近提交'");
    for (const suffix of ['', '-wal']) fs.copyFileSync(f.file + suffix, p + suffix);
    fs.appendFileSync(p + '-wal', Buffer.from('半帧'));
    const before = directoryState(copy);
    assert.equal(readTaskRows(p).rows[0].title, '最近提交');
    assert.deepEqual(directoryState(copy), before);
  } finally {
    db.close();
  }
});
test('回滚模式冻结副本可读，在写事务中保留可用状态', (t) => {
  const f = fixture(t),
    db = f.db();
  try {
    assert.equal(f.store.snapshot().health.sql, 'ok');
    db.exec("BEGIN EXCLUSIVE; UPDATE tasks SET status='failed'");
    assert.equal(f.store.snapshot().tasks.find((t) => t.id === 'sl:old').state, 'completed');
    db.exec('COMMIT');
    assert.equal(f.store.snapshot().tasks.find((t) => t.id === 'sl:old').state, 'failed');
  } finally {
    db.close();
  }
});
test('缺失 DB 仍展示四名人物和 Python 派单，不创建数据库', (t) => {
  const f = fixture(t);
  assert.equal(f.store.snapshot().health.sql, 'missing');
  assert.deepEqual(f.store.snapshot().actors.map(a => a.name), ['gemini','codex','claude','dsh']);
  f.summary();
  f.run('running');
  assert.equal(f.store.snapshot().actors[1].mode, 'work');
  assert.deepEqual(fs.readdirSync(f.sqlDir), []);
});
test('实时输出按字节增量，保留 UTF-8 半字符，处理截断、轮换和 64 KiB 尾部', (t) => {
  const f = fixture(t),
    log = path.join(f.raw, 'one.jsonl');
  fs.writeFileSync(log, '起点\n');
  const tail = new LogTail(f.root, path.relative(f.root, log).split(path.sep).join('/'));
  assert.deepEqual(tail.read(), { reset: true, text: '起点\n' });
  assert.equal(tail.read().text, '');
  const ch = Buffer.from('复');
  fs.appendFileSync(log, ch.subarray(0, 2));
  assert.equal(tail.read().text, '');
  fs.appendFileSync(log, ch.subarray(2));
  assert.equal(tail.read().text, '复');
  fs.writeFileSync(log, '新\n');
  assert.deepEqual(tail.read(), { reset: true, text: '新\n' });
  fs.renameSync(log, log + '.old');
  fs.writeFileSync(log, '中'.repeat(TAIL));
  const read = tail.read();
  assert.ok(read.reset);
  assert.ok(Buffer.byteLength(read.text) <= TAIL);
  assert.ok(!read.text.includes('\uFFFD'));
  assert.throws(() => new LogTail(f.root, '../其他目录/one.jsonl'));
});
test('Antigravity 按宿主归属席位并从清单、数据库和日志读取模型', t => {
  const f = fixture(t);
  f.summary();
  const opus = 'claude-opus-5-5-high', oss = 'gpt-oss-120b-medium', neon = 'gemini-4-neon-high';
  const raw = path.join(f.raw, 'agy.jsonl');
  f.run('running', { agent:'antigravity', sender:'Codex', model:neon, raw_log:raw });
  fs.writeFileSync(raw, JSON.stringify({ status:'SUCCESS', model:opus, response:'done' }, null, 2));
  const logs = path.join(f.sqlDir, 'tasks');
  fs.mkdirSync(logs);
  const log = path.join(logs, 'neon.log');
  const stamp = new Date().toISOString();
  fs.writeFileSync(log, `ShareLane run: antigravity\nModel: ${opus}\nStarted: ${stamp}\n\n` +
    `ShareLane run: antigravity\nModel: agent default\nStarted: ${stamp}\n\n[stdout] ` +
    JSON.stringify({ conversation_id:'x', status:'SUCCESS', model_id:neon }) + '\n');
  const db = f.db(true);
  try {
    db.exec('ALTER TABLE tasks ADD COLUMN model_override TEXT; ALTER TABLE tasks ADD COLUMN observed_model TEXT');
    const insert = db.prepare('INSERT INTO tasks(id,agent,status,title,updated_at,model_override) VALUES(?,?,?,?,?,?)');
    insert.run('oss', 'antigravity', 'running', 'GPT-OSS review', stamp, oss);
    insert.run('neon', 'antigravity', 'running', 'Neon planning', stamp, null);
    const a = f.store.snapshot().actors;
    assert.equal(a.find(a => a.agent === 'claude').workload.running, 0);
    assert.equal(a.find(a => a.agent === 'codex').workload.running, 0);
    const gemini = a.find(a => a.agent === 'gemini');
    assert.equal(gemini.workload.running, 3);
    const models = () => Object.fromEntries(f.store.snapshot().actors.find(a => a.agent === 'gemini')
      .activeTasks.map(task => [task.id, task.model]));
    assert.deepEqual(models(), {
      'py:one': opus, 'sl:oss': oss, 'sl:neon': neon
    });
    db.prepare('UPDATE tasks SET observed_model = ? WHERE id = ?').run(opus, 'oss');
    assert.equal(models()['sl:oss'], opus);
  } finally {
    db.close();
  }
});
test('办公室只读展示通用用量窗口并使用配置阈值', async t => {
  const f = fixture(t);
  const stamp = Date.UTC(2026, 10, 26, 15);
  let now = stamp;
  fs.writeFileSync(path.join(f.sqlDir, 'agents.local.yaml'),
    'agents:\n  dsh:\n    usage:\n      file: usage.json\n      threshold: 12\n' +
    '  codex:\n    usage:\n      file: missing.json\n');
  fs.writeFileSync(path.join(f.sqlDir, 'usage.json'), JSON.stringify({
    observedAt: new Date(stamp).toISOString(),
    secret: 'fixture-private-field',
    windows: [
      { name: 'short', remainingPercent: 11, resetsAt: new Date(stamp + 60 * 60_000).toISOString() },
      { name: 'long', remainingPercent: 65 },
      { name: 'expired', remainingPercent: 0, resetsAt: new Date(stamp).toISOString() },
      { name: 'invalid', remainingPercent: 101 }
    ]
  }));
  const before = directoryState(f.sqlDir);
  const store = new OfficeStore(f.root, { now: () => now, geminiHome: f.root });
  t.after(() => store.close());
  const snapshot = store.snapshot();
  const dsh = () => store.snapshot().actors.find(actor => actor.agent === 'dsh');
  assert.equal(dsh().quota.state, 'low');
  assert.equal(dsh().mode, 'tired');
  assert.equal(snapshot.actors.find(actor => actor.agent === 'codex').quota.state, 'unknown');
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture-private-field/);
  const view = await officeView(snapshot);
  assert.deepEqual(view.hotbar.children.map(card => card.dataset.key), ['gemini', 'codex', 'claude', 'dsh']);
  assert.equal(cardQuota(view.hotbar.children[3]), 'short 11% · long 65%');
  assert.equal(cardQuota(view.hotbar.children[1]), undefined);
  const fields = detailFields(view, 'dsh');
  assert.match(fields.short, /^11% · 重置 /);
  assert.equal(fields.long, '65%');
  assert.equal(fields.expired, undefined);
  now += 16 * 60_000;
  assert.equal(dsh().quota.state, 'low');
  assert.equal(dsh().quota.windows[1].lastObservedPercent, 65);
  now += 45 * 60_000;
  assert.equal(dsh().quota.state, 'unknown');
  assert.deepEqual(directoryState(f.sqlDir), before);
});

test('清单原子替换能触发刷新，关闭后释放所有目录监听', async (t) => {
  const f = fixture(t);
  f.summary();
  f.run('running');
  const update = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('未收到清单变更')), 1900);
    f.store.start((s) => {
      if (s.actors[1].mode === 'idle' && s.tasks.some(t => t.state === 'completed')) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  const manifest = path.join(f.raw, 'one.run.json'),
    alt = manifest + '.tmp';
  const r = JSON.parse(fs.readFileSync(manifest));
  r.state = 'completed';
  fs.writeFileSync(alt, JSON.stringify(r));
  fs.renameSync(alt, manifest);
  await update;
  f.store.close();
  assert.equal(f.store.watchers.size, 0);
});

test('独立写线程持有 WAL 写锁并连续提交，聚合器并行读取', { timeout: 20000 }, async (t) => {
  const { Worker } = require('node:worker_threads');
  const { once } = require('node:events');
  const f = fixture(t),
    initial = f.db();
  initial.close();
  const shared = new SharedArrayBuffer(12),
    gate = new Int32Array(shared);
  const source = [
    "const {workerData,parentPort}=require('node:worker_threads');",
    "const {DatabaseSync}=require('node:sqlite');",
    'const g=new Int32Array(workerData.shared), db=new DatabaseSync(workerData.path);',
    "db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE');",
    "const put=db.prepare('UPDATE tasks SET title=?');put.run('未提交');parentPort.postMessage('locked');",
    "Atomics.wait(g,0,0);db.exec('COMMIT');",
    'for(let i=1;i<=32;i++){',
    '  put.run(String(i));Atomics.store(g,1,i);',
    // Pause at two committed versions so a busy test runner cannot miss both.
    '  if(i===1 || i===16){parentPort.postMessage(i);Atomics.wait(g,0,i===1?1:2);}',
    '  Atomics.wait(g,2,0,3);',
    '}',
    'db.close();parentPort.close();'
  ].join('\n');
  const worker = new Worker(source, { eval: true, workerData: { shared, path: f.file } });
  t.after(() => worker.terminate());
  const exit = once(worker, 'exit');
  await once(worker, 'message');
  assert.equal(readTaskRows(f.file).rows[0].title, '已完成');
  let reads = 0;
  const observed = new Set();
  const read = () => {
    const s = f.store.snapshot();
    reads++;
    const row = s.tasks.find((x) => x.id === 'sl:old');
    if (row) observed.add(row.title);
    return row?.title;
  };
  for (const [signal, version] of [[1, 1], [2, 16]]) {
    const milestone = once(worker, 'message');
    Atomics.store(gate, 0, signal);
    Atomics.notify(gate, 0);
    assert.deepEqual(await milestone, [version]);
    assert.equal(read(), String(version));
  }
  Atomics.store(gate, 0, 3);
  Atomics.notify(gate, 0);
  const start = performance.now();
  while (Atomics.load(gate, 1) < 32 && performance.now() - start < 4000) {
    read();
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.deepEqual(await exit, [0]);
  assert.equal(Atomics.load(gate, 1), 32);
  assert.ok(reads > 1 && observed.size > 1);
  assert.equal(readTaskRows(f.file).rows[0].title, '32');
  t.diagnostic('独立写端提交 32 次，期间读取 ' + reads + ' 次，观察到 ' + observed.size + ' 个提交版本');
});
test('自建任务只有真实执行记录才占工位，交互与派单独立计算并行数', t => {
  const f = fixture(t);
  const hosts = {codex: 'codex', claude: 'claude', dsh: 'dsh', gemini: 'antigravity'};
  const cards = Object.fromEntries(Object.entries(hosts).map(([role, host]) =>
    [role, writeSelfManagedCard(f.root, `self-${role}`, host)]));
  // in_progress alone is not activity: no actor is busy yet.
  let snapshot = f.store.snapshot();
  assert.equal(snapshot.tasks.length, 4);
  for (const actor of snapshot.actors) {
    assert.notEqual(actor.zone, 'work');
    assert.equal(actor.mode, 'idle');
    if (actor.task) {
      assert.equal(actor.task.executionActive, false);
      assert.equal(actor.task.runs.length, 0);
    }
  }
  for (const [role, host] of Object.entries(hosts)) addExecutionRun(f.root, `self-${role}`, host);
  snapshot = f.store.snapshot();
  for (const actor of snapshot.actors) {
    const card = cards[actor.agent];
    assert.deepEqual([actor.mode, actor.zone, actor.label], ['work', 'work', '工作中']);
    assert.deepEqual([actor.task.agent, actor.task.state, actor.task.card], [actor.agent, 'in_progress', card]);
    assert.equal(actor.task.interactionAnchor, '#交互记录');
    assert.deepEqual(actor.tasks, [actor.task]);
    assert.deepEqual(actor.activeTasks.map(task => task.card), [card]);
    assert.equal(actor.task.runs.length, 1);
    assert.equal(actor.task.runs[0].source, 'task_run');
    assert.deepEqual(actor.workload, {parallel: 1, running: 1, queued: 0, coaching: 0, attention: 0, active: 1});
  }

  const codex = () => f.store.snapshot().actors.find(actor => actor.agent === 'codex');
  f.summary();
  f.run('queued', {sender: 'codex'});
  let actor = codex();
  assert.equal(actor.mode, 'work');
  assert.equal(actor.workload.parallel, 1);
  f.run('running', {sender: 'codex'});
  actor = codex();
  assert.equal(actor.mode, 'work');
  assert.equal(actor.task.id, 'py:one');
  assert.ok(actor.activeTasks.some(task => task.id === 'py:one' && task.state === 'running'));
  assert.ok(actor.activeTasks.some(task => task.card === cards.codex));
  assert.equal(actor.workload.parallel, 2);

  writeSelfManagedCard(f.root, 'self-codex', 'codex', 'closed');
  assert.deepEqual(codex().activeTasks.map(task => task.id), ['py:one']);
});
test('历史 JSONL 只标识执行端，进行中的旧摘要等待下一轮', (t) => {
  const f = fixture(t);
  f.summary();
  fs.writeFileSync(path.join(f.raw, 'round-02_claude.jsonl'), '{}\n');
  const actor = f.store.snapshot().actors.find((x) => x.agent === 'claude');
  assert.equal(actor.mode, 'idle');
  assert.equal(actor.task.state, 'awaiting_round');
  assert.equal(actor.activeTasks[0].status, 'awaiting');
  assert.equal(actor.workload.parallel, 0);
  assert.equal(actor.task.round, 2);
});
test('相同 task_id 的 Python 轮次与 SQL 镜像只产生一个人物', (t) => {
  const f = fixture(t),
    db = f.db();
  db.close();
  f.summary();
  const note = path.join(f.dir, '断点摘要.md');
  fs.writeFileSync(note, fs.readFileSync(note, 'utf8').replace('title:', 'task_id: old\ntitle:'));
  f.run('running');
  const s = f.store.snapshot();
  assert.equal(s.tasks.length, 1);
  assert.equal(s.actors[1].mode, 'work');
  assert.equal(s.actors[1].workload.running, 1);
  assert.equal(s.actors[1].activeTasks.length, 1);
  assert.ok(s.actors[1].task.summary.endsWith('断点摘要.md'));
});
test('ShareLane caller_agent 在跨源合并两侧补齐，指导者打开同一卡片', t => {
  const f = fixture(t), db = f.db();
  const note = path.join(f.dir, '断点摘要.md');
  fs.writeFileSync(note, '---\ntask_id: old\ntitle: 同一卡片\nstatus: in_progress\n---\n');
  try {
    db.exec("ALTER TABLE tasks ADD COLUMN caller_agent TEXT; UPDATE tasks SET caller_agent='antigravity', status='queued'");
    const guide = () => f.store.snapshot().actors.find(a => a.agent === 'gemini');
    assert.equal(guide().label, '休息中');
    db.exec("UPDATE tasks SET status='completed'");
    f.run('running', { sender: '', started_at: '2026-11-26T09:00:00Z' });
    const merged = guide();
    assert.deepEqual([merged.task.source, merged.task.sender, merged.label], ['python', 'antigravity', '指导中']);
    assert.match(merged.task.card, /断点摘要\.md$/);
    db.exec("UPDATE tasks SET status='running', caller_agent=NULL, updated_at='2026-11-26T10:00:00Z'");
    f.run('running', { sender: 'Gemini', started_at: '2026-11-26T09:00:00Z' });
    const sql = guide();
    assert.deepEqual([sql.task.source, sql.task.sender, sql.label], ['database', 'Gemini', '指导中']);
    assert.equal(sql.task.card, merged.task.card);
  } finally { db.close(); }
});
test('从 Claude 启动流读取实际模型', (t) => {
  const f = fixture(t);
  f.summary();
  const p = path.join(f.raw, 'one.jsonl');
  fs.writeFileSync(p, JSON.stringify({ type: 'system', subtype: 'init', model: 'deepseek-chat' }) + '\n');
  f.run('running', { agent: 'claude', model: '', raw_log: p });
  const s = f.store.snapshot();
  const actor = s.actors.find(a => a.agent === 'claude');
  assert.equal(actor.name, 'claude');
  assert.equal(actor.activeTasks[0].model, 'deepseek-chat');
  assert.equal(actor.quota.state, 'unknown');
});

test('Gemini 两个数据库按会话最新步数去重，快照读取不改变源库，仅返回聚合数', t => {
  const f=fixture(t),dirs=['antigravity','antigravity-cli'].map(n=>path.join(f.root,n));
  const rows=[
    [['same',600,'2026-10-01T00:00:00Z'],['desktop',15,'2026-11-01T00:00:00Z']],
    [['same',8,'2026-11-02T00:00:00Z'],['cli',0,'2026-11-01T00:00:00Z']]
  ];
  const dbs=dirs.map((dir,i)=>{
    fs.mkdirSync(dir);
    const db=new DatabaseSync(path.join(dir,'conversation_summaries.db'));
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries(conversation_id TEXT,step_count INTEGER,last_modified_time TEXT)');
    const ins=db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)');
    for (const row of rows[i]) ins.run(...row);
    return db;
  });
  try {
    const before=dirs.map(directoryState);
    assert.deepEqual(geminiActivity(f.root),{available:2,stale:false,sessions:3,steps:23});
    assert.deepEqual(dirs.map(directoryState),before);
    assert.deepEqual(geminiActivity(f.dir),{available:0,stale:true,sessions:0,steps:0});
  } finally {dbs.forEach(db=>db.close());}
});
test('Gemini 感知本机活动，无任务卡时仍留在休息区', t => {
  const f = fixture(t);
  let now = Date.UTC(2026, 10, 26, 15);
  const geminiHome = path.join(f.root, 'gemini-home');
  const directory = path.join(geminiHome, 'antigravity-cli');
  const file = path.join(directory, 'conversation_summaries.db');
  fs.mkdirSync(directory, { recursive: true });
  const createDb = () => {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries(conversation_id TEXT,step_count INTEGER,last_modified_time TEXT)');
    return db;
  };
  let db = createDb();
  const store = new OfficeStore(f.root, {
    geminiHome, now: () => now
  });
  const gemini = () => store.snapshot().actors.find(a => a.agent === 'gemini');
  const old = new Date(now - 60 * 60 * 1000).toISOString();
  try {
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run('session', 100, old);
    assert.equal(f.store.snapshot().actors[0].mode, 'idle');
    assert.equal(gemini().mode, 'idle', '历史会话仅建立采样基线');

    now += 1000;
    const modifiedAt = now;
    db.prepare("UPDATE conversation_summaries SET last_modified_time=? WHERE conversation_id='session'")
      .run(String(modifiedAt / 1000));
    let actor = gemini();
    assert.deepEqual([actor.zone, actor.mode, actor.label, actor.localWork], ['lounge', 'idle', '休息中', true]);
    assert.equal(actor.task, null);
    assert.deepEqual(actor.activity, { available: 1, stale: true, sessions: 1, steps: 100 });

    const localCard = writeSelfManagedCard(f.root, 'gemini-local', 'antigravity');
    assert.equal(gemini().task, null, '仅 in_progress 和所有权不算活动');
    addExecutionRun(f.root, 'gemini-local', 'antigravity', { now: new Date(now).toISOString() });
    assert.equal(gemini().task.card, localCard, '本机会话活动保留已关联的自建卡');
    writeSelfManagedCard(f.root, 'gemini-local', 'antigravity', 'closed');
    assert.equal(gemini().task, null);

    f.summary();
    f.run('running');
    assert.equal(gemini().label, '指导中');
    f.run('completed');
    assert.equal(gemini().zone, 'lounge');
    f.summary('closed');
    assert.equal(gemini().localWork, true);

    now = modifiedAt + 120_000;
    assert.deepEqual([gemini().zone, gemini().localWork], ['lounge', true]);
    now++;
    assert.deepEqual([gemini().zone, gemini().mode, gemini().localWork], ['lounge', 'idle', false]);

    db.exec("UPDATE conversation_summaries SET step_count=101 WHERE conversation_id='session'");
    assert.equal(gemini().localWork, true, '最近观测到的步数增长也是活跃证据');
    now += 120_001;
    assert.equal(gemini().mode, 'idle');
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run('imported', 9000, old);
    assert.equal(gemini().mode, 'idle', '导入旧会话不算新活动');

    db.close();
    fs.renameSync(file, file + '.old');
    db = createDb();
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run('session', 9000, String(modifiedAt / 1000));
    assert.equal(gemini().mode, 'idle', '重放旧数据库不算近期步数增长');
  } finally {
    db.close();
    store.close();
  }
});
test('单卡按 task_id 合并 SQL、Python 与卡片，并提供同一文件内的交互锚点', t => {
  const f=fixture(t), db=f.db(), card='其他任务/26112612_单卡.md';
  db.prepare('UPDATE tasks SET mirror_path=?').run(card);db.close();
  fs.writeFileSync(path.join(f.root,card),'---\nsource: python\ntask_id: old\nraw_key: by-id/old\nstatus: in_progress\ntitle: 单卡\n---\n# 单卡\n\n---\n\n## 交互记录\n<!-- ad:interactions -->\n');
  const raw=path.join(f.root,'.agentdeck/raw/by-id/old');fs.mkdirSync(raw,{recursive:true});
  fs.writeFileSync(path.join(raw,'one.run.json'),JSON.stringify({task_id:'old',agent:'codex',run_id:'one',round:1,state:'running'}));
  const s=f.store.snapshot();
  assert.equal(s.tasks.length,1);assert.equal(s.tasks[0].card,card);assert.equal(s.tasks[0].interactionAnchor,'#交互记录');
});
test('新卡按“进展与执行记录”标题定位锚点，旧卡保留“交互记录”锚点', t => {
  const f=fixture(t), db=f.db(), card='其他任务/26112613_新结构卡.md';
  db.prepare('UPDATE tasks SET mirror_path=?').run(card);db.close();
  const head='---\nsource: python\ntask_id: fresh\nraw_key: by-id/fresh\nstatus: in_progress\ntitle: 新结构卡\n---\n# 新结构卡\n\n';
  fs.writeFileSync(path.join(f.root,card),head+'---\n\n## 进展与执行记录\n<!-- ad:interactions -->\n');
  const fresh=f.store.snapshot().tasks.find(task=>task.task_id==='fresh');
  assert.equal(fresh.interactionAnchor,'#进展与执行记录');
  fs.writeFileSync(path.join(f.root,card),head+'---\n\n## 交互记录\n<!-- ad:interactions -->\n');
  const legacy=f.store.snapshot().tasks.find(task=>task.task_id==='fresh');
  assert.equal(legacy.interactionAnchor,'#交互记录');
  fs.writeFileSync(path.join(f.root,card),head+'正文尚未分节\n');
  const plain=f.store.snapshot().tasks.find(task=>task.task_id==='fresh');
  assert.equal(plain.interactionAnchor,'#交互记录');
});

test('接力换执行端仍按清单 task_id 归并，任务仅有卡片或跨库镜像时也可导航', t=>{
  const f=fixture(t),db=f.db();
  const card='其他任务/已交付.md';
  fs.writeFileSync(path.join(f.root,card),'---\ntask_id: old\nsource: python\nraw_key: by-id/old\nstatus: completed\n---\n');
  db.close();
  const noRun=f.store.snapshot();
  assert.equal(noRun.tasks.length,1);assert.equal(noRun.tasks[0].card,card);
  // A legacy manifest can live outside the new raw_key until the old supervisor exits.
  f.run('running',{agent:'claude',task_id:'old'});
  const live=f.store.snapshot();
  assert.equal(live.tasks.length,1);
  assert.deepEqual([live.tasks[0].task_id,live.tasks[0].agent,live.tasks[0].card,live.tasks[0].interactionAnchor],
    ['old','claude',card,'#交互记录']);
  fs.writeFileSync(path.join(f.root,'其他任务/其他库镜像.md'),'---\ntask_id: imported\nsource: sharelane\nagent: codex\nstatus: completed\n---\n');
  assert.equal(f.store.snapshot().tasks.filter(x=>x.task_id==='imported').length,1);
});

test('办公室保留短号，工位和详情弹窗可打开原卡与交互锚点', async t => {
  const f = fixture(t);
  const selfCard = writeSelfManagedCard(f.root, 'ad-a2n7_自建卡', 'dsh');
  const projectCard = '项目/Example Project/ad-ex.1_项目卡.md';
  const miscCard = '其他任务/ad-k7p2_杂项卡.md';
  fs.mkdirSync(path.dirname(path.join(f.root, projectCard)), { recursive: true });
  fs.writeFileSync(path.join(f.root, projectCard),
    '---\nsource: python\ntask_id: old\nraw_key: by-id/old\ncode: ad-ex.1\nstatus: in_progress\ntitle: 项目卡\n---\n');
  fs.writeFileSync(path.join(f.root, miscCard),
    '---\nsource: sharelane\ntask_id: misc\ncode: ad-k7p2\nagent: antigravity\nstatus: queued\ntitle: 杂项卡\n---\n');
  const db = f.db();
  db.prepare('UPDATE tasks SET mirror_path=? WHERE id=?').run(projectCard, 'old');
  db.close();
  addExecutionRun(f.root, 'ad-a2n7_自建卡', 'dsh');
  f.run('running', { task_id: 'old', sender: '', transcript: '项目/Example Project/26112614_项目卡.md' });

  const snapshot = f.store.snapshot();
  assert.equal(snapshot.tasks.length, 3);
  const project = snapshot.tasks.find(task => task.task_id === 'old');
  const misc = snapshot.tasks.find(task => task.task_id === 'misc');
  assert.deepEqual([project.code, project.card, project.mode], ['ad-ex.1', projectCard, 'work']);
  assert.deepEqual([misc.code, misc.card, misc.mode], ['ad-k7p2', miscCard, null]);
  for (const [code, title] of [['ad-ex.7.5.10', '实验十'], ['ad-ex.7.5.8.1', '实验八子卡'], ['ad-ex.a2n7', '非实验']]) {
    const card = `项目/Example Project/${code}_${title}.md`;
    fs.writeFileSync(path.join(f.root, card), `---\nsource: python\ntask_id: ${code}\nraw_key: by-id/${code}\ncode: ${code}\ntitle: ${title}\nagent: dsh\nstatus: in_progress\n---\n`);
    assert.equal(f.store.snapshot().tasks.find(task => task.task_id === code).code, code);
  }

  class TFile { constructor(file) { this.path = file; } }
  class FileSystemAdapter { getBasePath() { return f.root; } }
  class ItemView { constructor(leaf) { this.app = leaf.app; } }
  class Plugin {
    async loadData() { return {}; }
    registerView(_type, create) { this.createView = create; }
    registerMarkdownCodeBlockProcessor() {}
    addCommand() {}
    registerDomEvent() {}
    registerEvent() {}
  }
  const Module = require('node:module');
  const load = Module._load;
  const previousWindow = global.window;
  global.window = {};
  t.after(() => { if (previousWindow) global.window = previousWindow; else delete global.window; });
  Module._load = function (request, ...args) {
    if (request === 'obsidian') return { Plugin, ItemView, TFile, FileSystemAdapter, MarkdownRenderChild: class {}, setIcon() {} };
    if (request === './office-canvas.js') return {
      loadAtlas: () => ({ready: Promise.resolve()}),
      portrait: doc => doc.createElement('canvas')
    };
    return load.call(this, request, ...args);
  };
  const opened = [];
  const leaf = {
    openFile: async file => opened.push(file.path),
    openLinkText: async (link, source) => opened.push([link, source])
  };
  const app = {
    vault: {
      adapter: new FileSystemAdapter(),
      getAbstractFileByPath: file => fs.existsSync(path.join(f.root, file)) ? new TFile(file) : null,
    },
    workspace: { on() {}, onLayoutReady() {}, getLeaf: () => leaf, revealLeaf: async () => {} },
  };
  const main = require.resolve('../.obsidian/plugins/deck-office/main.js');
  let plugin;
  try {
    const Office = require(main);
    plugin = new Office();
    plugin.app = app;
    plugin.manifest = { dir: path.dirname(main) };
    await plugin.onload();
  } finally {
    Module._load = load;
    delete require.cache[main];
  }
  t.after(() => URL.revokeObjectURL(plugin.workerURL));
  await t.test('independent preferences survive a simulated plugin restart', async () => {
    const commands = new Map();
    let persisted = { officeInitialized: true };
    const calls = [];
    const restart = async () => {
      const instance = new plugin.constructor();
      instance.app = { workspace: { getLeavesOfType(type) {
        return [{ view: { scheduleRefresh: () => calls.push(type) } }];
      } } };
      instance.loadData = async () => JSON.parse(JSON.stringify(persisted));
      instance.saveData = async data => { persisted = JSON.parse(JSON.stringify(data)); };
      instance.settings = await instance.loadData();
      instance.addCommand = cmd => commands.set(cmd.id, cmd.callback);
      instance.refreshExplorerHistory = () => calls.push('explorer');
      instance.syncNativeGraphs = async () => calls.push('native');
      instance.installHistoryCommands();
      return instance;
    };
    const opts = plugin.graphLayout.historyOptions;
    const initial = await restart();
    assert.ok(opts(initial.settings).showHistory && opts(initial.settings, 'explorer').showHistory);
    await commands.get('toggle-task-history-graph')();
    assert.deepEqual(calls.splice(0), ['agentdeck-graph', 'native']);
    const next = await restart();
    assert.equal(opts(next.settings).showHistory, false);
    assert.equal(opts(next.settings, 'explorer').showHistory, true);
    await commands.get('toggle-task-history-explorer')();
    assert.deepEqual(calls.splice(0), ['explorer']);
    await commands.get('toggle-task-history-graph')();
    await commands.get('toggle-task-history-cancelled')();
    const final = await restart();
    assert.equal(opts(final.settings).showHistory, true);
    assert.equal(opts(final.settings, 'explorer').showHistory, false);
    assert.equal(opts(final.settings, 'local').showHistory, true);
    assert.equal(opts(final.settings).showCancelled, true);
    assert.equal(final.settings.officeInitialized, true);
    assert.equal(await final.toggleCoordinatorRetention('hub'), true);
    const restored = await restart();
    assert.deepEqual(restored.settings.retainedCoordinators, ['hub']);
    assert.equal(await restored.toggleCoordinatorRetention('hub'), false);
    restored.saveData = async () => { throw new Error('write failed'); };
    await assert.rejects(restored.toggleCoordinatorRetention('hub'), /write failed/);
    assert.deepEqual(restored.settings.retainedCoordinators, []);
  });
  await t.test('native graph filters preserve existing queries, colors and local neighbors', async () => {
    const instance = new plugin.constructor();
    instance.graphLayout = plugin.graphLayout;
    instance.settings = { appliedGraphPresetVersion: 4, appliedGraphPresetHash: 'p',
      appliedLocalGraphLeaves: { local: '4:p' }, showGraphHistory: false, showExplorerHistory: false };
    const base = { search: 'tag:#user -[status:cancelled]', colorGroups: [{ query: 'custom' }] };
    const native = { options: { ...base } };
    let local = { ...base };
    const leaf = { id: 'local', getViewState: () => ({ type: 'localgraph', state: { options: local } }),
      setViewState: async vs => { local = vs.state.options; } };
    instance.app = {
      internalPlugins: { getPluginById: () => ({ enabled: true, instance: native }) },
      workspace: { getLeavesOfType: type => type === 'localgraph' ? [leaf] : [] },
    };
    instance.readGraphPreset = () => ({ version: 4, hash: 'p', global: {}, local: {} });
    instance.saveData = async () => {};
    await instance.syncNativeGraphs();
    assert.match(native.options.search, /review_status:passed/);
    assert.deepEqual(local, base);
    instance.settings.showGraphHistory = true;
    instance.settings.showCancelledTasks = true;
    await instance.syncNativeGraphs();
    assert.deepEqual(native.options, { ...base, search: 'tag:#user' });
    assert.deepEqual(local, native.options);
    const frontmatters = new Map([
      ['Projects/X/ad-x.1_Active.md', { status: 'running' }],
      ['Projects/X/ad-x.2_Closed.md', { status: 'closed' }],
      ['Projects/X/ad-x.3_Cancelled.md', { status: 'cancelled' }],
    ]);
    instance.app.vault = { getAbstractFileByPath: p => frontmatters.has(p) ? { path: p } : null };
    instance.app.metadataCache = { getFileCache: f => ({ frontmatter: frontmatters.get(f.path) }) };
    const renderer = {
      nodes: [...frontmatters.keys()].map(id => ({ id, weight: 1, getDisplayText: () => id }))
    };
    instance.applyGraphNodeMetadata(renderer, false);
    assert.deepEqual(renderer.nodes.map(n => n._adHistorical), [false, true, true]);
  });
  plugin.rootDocuments = () => [];
  plugin.documentLeaf = () => null;
  const view = plugin.createView({ app });
  const rendered = [];
  const doc = {
    createElement(tag) {
      const element = {tag, ownerDocument: doc, dataset: {}, append() {}, setAttribute() {}};
      rendered.push(element);
      return element;
    }
  };
  view.details = {
    ownerDocument: doc,
    append() {},
    querySelector() { return null; },
    scrollTop: 0,
    replaceChildren() { rendered.length = 0; },
    showModal() { this.open = true; },
    close() { this.open = false; }
  };
  view.zoom = { open: false };
  view.snapshot = snapshot;
  await view.openActor('codex');
  await view.openActor('gemini');
  await view.openActor('dsh');
  await view.openNote(project.card, project.interactionAnchor);
  view.showActor('dsh');
  assert.equal(view.details.open, true);
  assert.match(rendered.find(element => element.className === 'ad-task-title').textContent, /自建卡/);
  assert.ok(rendered.some(element => element.textContent === '进行中'));
  await rendered.find(element => element.tag === 'button' && element.textContent === '打开任务卡').onclick();
  assert.deepEqual(opened, [projectCard, selfCard, [projectCard + '#交互记录', projectCard], selfCard]);
});

test('工位统计：只有新鲜执行记录占工位，状态、所有权或租约本身不占工位', t => {
  const f = fixture(t), db = f.db();
  try {
    db.prepare("UPDATE tasks SET status='queued'").run();
    db.prepare("INSERT INTO tasks(id,agent,status,title,updated_at) VALUES (?,?,?,?,?)")
      .run('t-async', 'antigravity', 'running', '远端占位测试', '2026-11-30T10:00:00Z');
    db.exec("UPDATE tasks SET status='async' WHERE id='t-async'");
    writeSelfManagedCard(f.root, 'ad-open1_待开始', 'dsh', 'open');
    writeSelfManagedCard(f.root, 'ad-async1_外部运行', 'antigravity', 'async');
    writeSelfManagedCard(f.root, 'ad-def1_暂缓', 'claude', 'deferred');
    writeSelfManagedCard(f.root, 'ad-done1_待验收', 'codex', 'completed');
    const snap = f.store.snapshot();
    for (const actor of snap.actors) {
      assert.equal(actor.workload.running, 0, actor.agent);
      assert.equal(actor.workload.parallel, 0, actor.agent);
      assert.notEqual(actor.zone, 'work', actor.agent);
    }
    for (const actor of snap.actors) {
      assert.ok(![actor.task, ...actor.activeTasks, ...actor.tasks].some(t => ['async','completed'].includes(t?.state)));
    }
    assert.ok(snap.workbench.current.some(t => t.status === 'in_progress' && t.async === true));
    assert.ok(snap.workbench.current.some(t => t.status === 'completed'));
    writeSelfManagedCard(f.root, 'ad-run1_进行中', 'dsh', 'in_progress');
    let dsh = f.store.snapshot().actors.find(a => a.agent === 'dsh');
    assert.notEqual(dsh.zone, 'work', '仅 in_progress 与所有权不构成活动');
    assert.equal(dsh.mode, 'idle');
    addExecutionRun(f.root, 'ad-run1_进行中', 'dsh');
    dsh = f.store.snapshot().actors.find(a => a.agent === 'dsh');
    assert.equal(dsh.zone, 'work');
    assert.equal(dsh.mode, 'work');
    assert.equal(dsh.workload.running, 1);
  } finally { db.close(); }
});

test('交互静默过期和已完成待审卡不再驱动工位忙碌，残余运行仍保留历史', t => {
  const f = fixture(t);
  const card = '其他任务/exp-1_过期测试.md';
  fs.writeFileSync(path.join(f.root, card),
    '---\nsource: python\ntask_id: exp-1\nraw_key: by-id/exp-1\nagent: codex\nstatus: in_progress\nreview_status: pending\ntitle: exp\n---\n');
  addExecutionRun(f.root, 'exp-1', 'codex', {
    now: new Date(Date.now() - 16 * 60 * 1000).toISOString(),
  });
  let actor = f.store.snapshot().actors.find(a => a.agent === 'codex');
  assert.notEqual(actor.zone, 'work', 'silent run older than 15 minutes is not busy');
  assert.equal(actor.mode, 'idle');
  const task = f.store.snapshot().tasks.find(t => t.task_id === 'exp-1');
  assert.equal(task.checkpoint, 'in_progress', 'expiry keeps task status and resumability');
  assert.equal(task.executionActive, false);

  addExecutionRun(f.root, 'exp-1', 'codex');
  fs.writeFileSync(path.join(f.root, card), fs.readFileSync(path.join(f.root, card), 'utf8')
    .replace('status: in_progress', 'status: completed'));
  const snapshot = f.store.snapshot();
  actor = snapshot.actors.find(a => a.agent === 'codex');
  assert.notEqual(actor.zone, 'work', 'completed pending review stops driving busy state');
  const completed = snapshot.tasks.find(t => t.task_id === 'exp-1');
  assert.equal(completed.executionActive, false);
  assert.equal(completed.runs.length, 0, 'residual running row is not shown as live work');
  assert.ok(snapshot.workbench.current.some(row => row.taskId === 'exp-1' && row.status === 'completed'));
  assert.equal(snapshot.workbench.current.find(row => row.taskId === 'exp-1').executionActive, false);
});

test('完成待审卡隐藏交互残余，但保留仍在运行的真实派单 worker', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, '断点摘要.md'),
    '---\ntask_id: live-worker\ntitle: 中文核对\nstatus: completed\nreview_status: pending\n---\n');
  f.run('running', { task_id: 'live-worker' });
  const snapshot = f.store.snapshot();
  const actor = snapshot.actors.find(item => item.agent === 'codex');
  assert.equal(actor.zone, 'work');
  assert.equal(actor.mode, 'work');
  const task = snapshot.tasks.find(item => item.task_id === 'live-worker');
  assert.equal(task.checkpoint, 'completed');
  assert.equal(task.executionActive, true);
  assert.equal(task.runs.length, 1);
  const row = snapshot.workbench.current.find(item => item.taskId === 'live-worker');
  assert.ok(row);
  assert.equal(row.status, 'completed');
  assert.equal(row.executionActive, true);
});

test('reader.cjs 双向兼容新版 [!ad-goal] + H3 本地时间交接卡与历史裸 ad:goal + H2 UTC 旧卡', t => {
  const f = fixture(t);
  const newCard = '其他任务/ad-new1_新版排版卡.md';
  const oldCard = '其他任务/ad-old1_旧版排版卡.md';
  fs.writeFileSync(path.join(f.root, newCard), [
    '---',
    'source: python',
    'task_id: plan-new-1',
    'raw_key: by-id/plan-new-1',
    'code: ad-new1',
    'status: open',
    'review_status: pending',
    'agent: gemini-web:main',
    'title: 新版排版卡',
    'updated_at: 2026-11-29T11:30:00.000Z',
    '---',
    '<div class="ad-header"><span class="ad-code">ad-new1</span><span class="ad-title">新版排版卡</span></div>',
    '# 任务概览',
    '<!-- ad:goal -->',
    '> [!ad-goal] 核心目标',
    '> 完成目标：',
    '> - 第一项',
    '> - 第二项',
    '<!-- /ad:goal -->',
    '# 进展与执行记录',
    '<!-- ad:interactions -->',
    '### gemini-web:main（本地交接） · 2026-11-29 19:30:26',
  ].join('\n'));
  fs.writeFileSync(path.join(f.root, oldCard), [
    '---',
    'source: python',
    'task_id: plan-old-1',
    'raw_key: by-id/plan-old-1',
    'code: ad-old1',
    'status: in_progress',
    'review_status: pending',
    'agent: codex',
    'title: 旧版排版卡',
    'updated_at: 2026-11-28 18:00:00',
    '---',
    '# 旧版排版卡',
    '<!-- ad:goal -->',
    '旧版裸目标段落',
    '<!-- /ad:goal -->',
    '## 进展与执行记录',
    '<!-- ad:interactions -->',
    '## gemini-web:main（方案定稿） 2026-11-28T10:00:00.000Z',
  ].join('\n'));

  const snap = f.store.snapshot();
  const newTask = snap.tasks.find(item => item.task_id === 'plan-new-1');
  const oldTask = snap.tasks.find(item => item.task_id === 'plan-old-1');
  assert.ok(newTask);
  assert.equal(newTask.code, 'ad-new1');
  assert.equal(newTask.interactionAnchor, '#进展与执行记录');
  assert.ok(oldTask);
  assert.equal(oldTask.code, 'ad-old1');
  assert.equal(oldTask.interactionAnchor, '#进展与执行记录');
});

test('main.js 防御：closed 任务被过滤、未知 status 有兜底徽标', async t => {
  const f = fixture(t);
  f.summary();
  f.run('running', { agent: 'codex' });
  const snapshot = f.store.snapshot();
  const codex = snapshot.actors.find(a => a.agent === 'codex');
  const closedTask = { ...codex.activeTasks[0], id: 'closed-1', state: 'closed', checkpoint: 'closed' };
  const unknownTask = { ...codex.activeTasks[0], id: 'odd-1', status: 'mystery-status' };
  codex.activeTasks = [unknownTask, closedTask, ...codex.activeTasks];
  codex.tasks = [...codex.activeTasks];
  const view = await officeView(snapshot);
  view.showActor('codex');
  const ids = [];
  const badges = [];
  (function walk(el) {
    if (!el || typeof el !== 'object') return;
    if (el.dataset?.taskId) ids.push(el.dataset.taskId);
    if (el.className === 'ad-badge' && el.textContent) badges.push(el.textContent);
    for (const c of el.children || []) walk(c);
  })(view.details);
  assert.equal(ids.includes('closed-1'), false);
  assert.equal(ids.includes('odd-1'), true);
  assert.ok(badges.includes('状态待确认'));
});

test('实时态势：紧凑脉搏、网页直派完成高亮与可选远端算力小灯', async t => {
  const f = fixture(t);
  const now = Date.UTC(2026, 10, 29, 12, 0, 0);
  const taskId = 'web-direct-1';
  fs.writeFileSync(path.join(f.root, `其他任务/${taskId}.md`),
    `---\nsource: python\ntask_id: ${taskId}\nraw_key: by-id/${taskId}\nagent: codex\nstatus: completed\n` +
    `sender: gemini-web:main\ntitle: 网页直派任务\nupdated_at: ${new Date(now - 60000).toISOString()}\n---\n`);
  const logFile = path.join(f.raw, 'web-direct.log');
  fs.writeFileSync(logFile, [
    JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'read_task_card' } }),
    JSON.stringify({ type: 'turn.completed' })
  ].join('\n') + '\n');
  const store = new OfficeStore(f.root, { now: () => now, quota: false });
  t.after(() => store.close());
  const snap = store.snapshot();
  const directTask = snap.tasks.find(task => task.task_id === taskId);
  assert.equal(directTask.webDirect, undefined);
  assert.equal(snap.remoteLights, null, '未配置远端目标时不渲染小灯');

  // 运行中的任务产生耗时与最近动作脉搏。
  f.summary();
  f.run('running', { agent: 'codex', started_at: new Date(now - 95000).toISOString(), raw_log: logFile });
  const running = store.snapshot().actors.find(a => a.agent === 'codex');
  const pulseTask = running.activeTasks.find(task => task.pulse);
  assert.ok(pulseTask);
  assert.equal(elapsedLabel(pulseTask.pulse.elapsedMs), '1m35s');
  assert.equal(pulseTask.pulse.action, '完成一轮');

  // 详情弹窗呈现紧凑脉搏，不渲染网页直派信息。
  const view = await officeView(store.snapshot());
  view.showActor('codex');
  const labels = [];
  (function walk(el) {
    if (!el || typeof el !== 'object') return;
    if (el.dataset?.field) labels.push(el.dataset.field);
    for (const c of el.children || []) walk(c);
  })(view.details);
  assert.ok(labels.includes('实时脉搏'));
  assert.equal(labels.includes('网页直派'), false);
  // 未配置远端目标时详情不出现远端算力行。
  assert.equal(labels.includes('远端算力'), false);

  // 配置了远端目标时，从本地缓存推导小灯状态。
  const targetsPath = path.join(f.sqlDir, 'remote-targets.local.json');
  fs.writeFileSync(targetsPath, JSON.stringify({ version: 1, targets: {} }));
  const cacheDir = path.join(f.root, '.agentdeck', 'raw', 'remote', 'gpu-node-1');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'cache.json'), JSON.stringify({
    target: 'gpu-node-1', tool: 'remote_host_telemetry', cachedAt: new Date(now).toISOString(),
    data: { gpu: { gpus: [{ utilization_percent: 80 }] } }
  }));
  const lit = new OfficeStore(f.root, { now: () => now, quota: false, remoteTargetsPath: targetsPath });
  t.after(() => lit.close());
  const lights = lit.snapshot();
  assert.deepEqual(lights.remoteLights, [{ id: 'gpu-node-1', state: 'busy' }]);
  assert.deepEqual(lights.actors[0].remoteLights, [{ id: 'gpu-node-1', state: 'busy' }]);
});

test('reader.cjs 兼容纯时间戳 [!ad-model] 新版时间线与历史 ## Agent / 交互记录 旧卡', t => {
  const f = fixture(t);
  const newCard = path.join(f.root, '其他任务/ad-new1_纯时间戳新卡.md');
  const legacyCard = path.join(f.root, '其他任务/ad-old1_旧版交互记录卡.md');
  fs.writeFileSync(newCard, [
    '---',
    'source: python',
    'task_id: task-new-1',
    'raw_key: by-id/task-new-1',
    'code: ad-new1',
    'title: 纯时间戳新卡',
    'status: in_progress',
    'agent: antigravity',
    'updated_at: 2026-11-29T16:00:00.000Z',
    '---',
    '# 进展与执行记录',
    '<!-- ad:interactions -->',
    '## 2026-11-29 23:55:00',
    '> [!ad-model] 协同模型',
    '> - **总控**：`Antigravity` · `Gemini 4 Hydrogen` · `high`',
    '> - **Subagent 1**：`Claude Code` · `claude-sonnet-5-5-high` · `high` · `✓ 24.1s`',
    '> - **Subagent 2**：`DSH` · `deepseek-v4.1-flash` · `high` · `✓ 14.3s`',
    '### Subagent 1',
    '> [!ad-reply]- Reply',
    '> ok',
  ].join('\n'));
  fs.writeFileSync(legacyCard, [
    '---',
    'source: python',
    'task_id: task-old-1',
    'raw_key: by-id/task-old-1',
    'code: ad-old1',
    'title: 旧版交互记录卡',
    'status: in_progress',
    'agent: codex',
    'updated_at: 2026-11-28T16:00:00.000Z',
    '---',
    '## 交互记录',
    '## Codex · 2026-11-28 23:00:00',
    '### ↳ Claude Code',
    '> [!ad-reply]- 回复',
    '> legacy ok',
  ].join('\n'));
  const store = new OfficeStore(f.root, { quota: false });
  t.after(() => store.close());
  const snap = store.snapshot();
  const n = snap.tasks.find(x => x.task_id === 'task-new-1');
  const o = snap.tasks.find(x => x.task_id === 'task-old-1');
  assert.equal(n.interactionAnchor, '#进展与执行记录');
  assert.equal(o.interactionAnchor, '#交互记录');
});

test('telemetry 归一化 unknown 模型与推理强度、失败首通归零并按项目路径归属', (t) => {
  const f = fixture(t);
  const now = new Date().toISOString();
  const cardDir = path.join(f.root, '项目', 'Example Project');
  fs.mkdirSync(cardDir, { recursive: true });
  fs.writeFileSync(path.join(cardDir, 'ad-ex.7777_Telemetry.md'), [
    '---',
    'task_id: task-ex-1',
    'code: ad-ex.7777',
    'title: Example telemetry',
    'status: completed',
    'agent: codex',
    'project: null',
    `updated_at: ${now}`,
    '---',
  ].join('\n'));
  fs.mkdirSync(path.join(f.root, '.agentdeck/state'), { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(f.root, '.agentdeck/state', 'agentdeck.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      project_name TEXT,
      mirror_path TEXT,
      task_file TEXT NOT NULL,
      log_path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      resumed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      usage_json TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
  `);
  db.prepare(`INSERT INTO tasks (id, agent, prompt, status, project_name, mirror_path, task_file, log_path, created_at, updated_at) VALUES (?, 'codex', 'p', 'completed', 'null', ?, 't1.md', 'l1.log', ?, ?)`)
    .run('task-ex-1', '项目/Example Project/ad-ex.7777_Telemetry.md', now, now);
  db.prepare(`INSERT INTO tasks (id, agent, prompt, status, project_name, mirror_path, task_file, log_path, created_at, updated_at) VALUES (?, 'dsh', 'p', 'failed', NULL, NULL, 't2.md', 'l2.log', ?, ?)`)
    .run('task-kimi-fail', now, now);
  db.prepare(`INSERT INTO task_runs (task_id, agent, model, effort, status, usage_json, started_at, finished_at) VALUES (?, 'codex', 'unknown', NULL, 'completed', ?, ?, ?)`)
    .run('task-ex-1', JSON.stringify({ inputTokens: 1000, freshInputTokens: 200, cachedInputTokens: 800 }), now, now);
  db.prepare(`INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at) VALUES (?, 'dsh', 'kimi-k3.1-pro', 'high', 'failed', ?, ?)`)
    .run('task-kimi-fail', now, now);
  db.close();

  const store = new OfficeStore(f.root, { quota: false });
  t.after(() => store.close());
  const snap = store.snapshot();
  const runs = snap.telemetry?.runs || [];
  const codexRun = runs.find(r => r.agent === 'codex');
  const kimiRun = runs.find(r => r.model === 'kimi-k3.1-pro');
  assert.ok(codexRun);
  assert.equal(codexRun.model, 'unknown');
  assert.equal(codexRun.effort, 'unknown');
  assert.equal(codexRun.project, 'Example Project');
  assert.equal(codexRun.inputTokens, 1000);
  assert.equal(codexRun.cachedTokens, 800);
  assert.ok(kimiRun);
  assert.equal(kimiRun.ok, false);
  assert.equal(kimiRun.firstPass, false);
});

test('reader.cjs telemetry 按叶子单元 1/n 计算首通率、排除编排父节点并把 cancelled 归零', (t) => {
  const f = fixture(t);
  const t0 = new Date(Date.now() - 300_000).toISOString();
  const t1 = new Date(Date.now() - 200_000).toISOString();
  const t2 = new Date(Date.now() - 100_000).toISOString();
  const db = new DatabaseSync(path.join(f.root, '.agentdeck/state/agentdeck.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      parent_id TEXT,
      no_card INTEGER NOT NULL DEFAULT 0,
      reassignments INTEGER NOT NULL DEFAULT 0,
      rework_of TEXT,
      title TEXT,
      project_name TEXT,
      observed_model TEXT,
      model_override TEXT,
      mirror_path TEXT,
      task_file TEXT NOT NULL,
      log_path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      resumed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      usage_json TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
  `);
  db.prepare(`INSERT INTO tasks (id, agent, prompt, status, parent_id, no_card, rework_of, title, task_file, log_path, created_at, finished_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 't.md', 'l.log', ?, ?, ?)`)
    .run('p-orch', 'antigravity', 'orchestrate', 'closed', null, 0, null, 'Orch', t0, t2, t2);
  db.prepare(`INSERT INTO tasks (id, agent, prompt, status, parent_id, no_card, rework_of, title, task_file, log_path, created_at, finished_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 't.md', 'l.log', ?, ?, ?)`)
    .run('c-1', 'codex', 'work 1', 'completed', 'p-orch', 1, null, 'Work', t0, t1, t1);
  db.prepare(`INSERT INTO tasks (id, agent, prompt, status, parent_id, no_card, rework_of, title, task_file, log_path, created_at, finished_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 't.md', 'l.log', ?, ?, ?)`)
    .run('c-2', 'codex', 'rework 1', 'completed', 'p-orch', 1, 'c-1', 'Work', t1, t2, t2);
  db.prepare(`INSERT INTO tasks (id, agent, prompt, status, parent_id, no_card, rework_of, title, task_file, log_path, created_at, finished_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 't.md', 'l.log', ?, ?, ?)`)
    .run('c-cancel', 'dsh', 'cancel me', 'cancelled', 'p-orch', 1, null, 'Cancel', t1, t2, t2);

  db.prepare(`INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run('p-orch', 'antigravity', 'Gemini 4 Hydrogen', 'medium', 'completed', t0, t2);
  db.prepare(`INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run('c-1', 'codex', 'gpt-6.2-sol', 'high', 'completed', t0, t1);
  db.prepare(`INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run('c-2', 'codex', 'gpt-6.2-sol', 'high', 'completed', t1, t2);
  db.prepare(`INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run('c-cancel', 'dsh', 'deepseek-v4.1-flash', 'default', 'cancelled', t1, t2);
  db.close();

  const store = new OfficeStore(f.root, { quota: false });
  t.after(() => store.close());
  const runs = store.snapshot().telemetry?.runs || [];
  const ag = runs.find(r => r.agent === 'antigravity');
  const codexScored = runs.filter(r => r.agent === 'codex' && typeof r.firstPassScore === 'number');
  const dshCancel = runs.find(r => r.agent === 'dsh');
  assert.ok(ag);
  assert.equal(ag.firstPassScore, null);
  assert.equal(codexScored.length, 1);
  assert.equal(codexScored[0].firstPassScore, 0.5);
  assert.ok(dshCancel);
  assert.equal(dshCancel.firstPassScore, 0);
});

// --- no_card slice residue, rework_of suppression and en vault localization ---

function boardFixture(t, lang = 'zh') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-office-board-'));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sqlDir = path.join(root, '.agentdeck/state');
  fs.mkdirSync(sqlDir, { recursive: true });
  if (lang === 'en') {
    fs.mkdirSync(path.join(root, 'Projects'), { recursive: true });
    fs.mkdirSync(path.join(root, 'Inbox'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Dashboard.md'), '# Dashboard\n');
  } else {
    fs.mkdirSync(path.join(root, '其他任务'), { recursive: true });
    fs.writeFileSync(path.join(root, '工作台.md'), '# 工作台\n');
  }
  const file = path.join(sqlDir, 'agentdeck.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE tasks(
    id TEXT PRIMARY KEY, agent TEXT, status TEXT, title TEXT, parent_id TEXT,
    updated_at TEXT, changed_files_json TEXT, mirror_path TEXT, no_card INTEGER,
    rework_of TEXT, conversation_closed_at TEXT, dismissed_at TEXT, worker_pid INTEGER
  )`);
  const insert = row => db.prepare(
    `INSERT INTO tasks(id, agent, status, title, parent_id, updated_at, changed_files_json,
       mirror_path, no_card, rework_of, conversation_closed_at, dismissed_at, worker_pid)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    row.id,
    row.agent || 'codex',
    row.status || 'running',
    row.title || row.id,
    row.parent_id || null,
    row.updated_at || new Date().toISOString(),
    row.changed_files_json || '[]',
    row.mirror_path || null,
    row.no_card ? 1 : 0,
    row.rework_of || null,
    row.conversation_closed_at || null,
    row.dismissed_at || null,
    row.worker_pid ?? null
  );
  const store = new OfficeStore(root, { quota: false });
  t.after(() => store.close());
  return { root, file, db, store, insert };
}
const activeIds = snapshot => snapshot.actors.flatMap(actor =>
  (actor.activeTasks || []).map(task => task.id));

test('no_card 已完成切片带改动文件时不再触发人工复核', t => {
  const f = boardFixture(t);
  const now = Date.now();
  const updated = new Date(now - 1000).toISOString();
  const slice = {
    noCard: true, state: 'completed', review: 'passed', mirror: null,
    changed: true, updated, source: 'database'
  };
  assert.equal(displayMode(slice, now), null, '已复核的 no_card 切片不进入待复核');
  assert.equal(
    displayMode({ ...slice, noCard: false, review: undefined }, now),
    'review',
    '普通完成卡仍按改动文件进入待复核'
  );
  assert.equal(displayMode({ ...slice, review: 'pending' }, now), 'review', '待复核状态仍保留');

  f.insert({ id: 'slice-a', status: 'completed', no_card: true, updated_at: updated, changed_files_json: '["src/a.ts"]' });
  f.db.close();
  const snapshot = f.store.snapshot();
  const task = snapshot.tasks.find(item => item.id === 'sl:slice-a');
  assert.ok(task);
  assert.equal(task.noCard, true);
  assert.equal(task.mode, null);
  assert.equal(activeIds(snapshot).includes('sl:slice-a'), false);
});

test('父任务已完成或关闭后，no_card 失败/完成子切片全部静默', t => {
  const f = boardFixture(t);
  const t1 = new Date(Date.now() - 60000).toISOString();
  const t2 = new Date(Date.now() - 30000).toISOString();
  f.insert({ id: 'p-done', agent: 'gemini', status: 'completed', updated_at: t2 });
  f.insert({ id: 'kid-failed', status: 'failed', parent_id: 'p-done', no_card: true, updated_at: t2 });
  f.insert({ id: 'p-closed', agent: 'gemini', status: 'completed', conversation_closed_at: t1, updated_at: t1 });
  f.insert({
    id: 'kid-completed', status: 'completed', parent_id: 'p-closed', no_card: true,
    updated_at: t2, changed_files_json: '["docs/a.md"]'
  });
  f.db.close();
  const snapshot = f.store.snapshot();
  for (const id of ['sl:kid-failed', 'sl:kid-completed']) {
    const task = snapshot.tasks.find(item => item.id === id);
    assert.ok(task, id);
    assert.equal(task.stale, true, id);
    assert.equal(task.mode, null, id);
    assert.equal(activeIds(snapshot).includes(id), false, id);
  }
  assert.equal(activeIds(snapshot).includes('sl:p-done'), false);
});

test('rework_of 目标与更新兄弟任务抑制旧 no_card 失败切片', t => {
  const f = boardFixture(t);
  const t1 = new Date(Date.now() - 120000).toISOString();
  const t2 = new Date(Date.now() - 60000).toISOString();
  const t3 = new Date(Date.now() - 30000).toISOString();
  f.insert({ id: 'p-run', agent: 'gemini', status: 'running', updated_at: t3 });
  f.insert({ id: 'p-other', agent: 'gemini', status: 'running', updated_at: t3 });
  f.insert({ id: 'failed-old', agent: 'codex', status: 'failed', parent_id: 'p-run', no_card: true, updated_at: t1 });
  f.insert({ id: 'retry-new', agent: 'codex', status: 'running', parent_id: 'p-run', no_card: true, updated_at: t2 });
  f.insert({ id: 'rework-target', agent: 'claude', status: 'failed', parent_id: 'p-run', no_card: true, updated_at: t1 });
  f.insert({
    id: 'rework-new', agent: 'dsh', status: 'running', parent_id: 'p-other', no_card: true,
    rework_of: 'rework-target', updated_at: t3
  });
  f.insert({ id: 'needs-keep', agent: 'claude', status: 'failed', parent_id: 'p-run', no_card: true, updated_at: t2 });
  f.db.close();
  const snapshot = f.store.snapshot();
  for (const id of ['sl:failed-old', 'sl:rework-target']) {
    const task = snapshot.tasks.find(item => item.id === id);
    assert.ok(task, id);
    assert.equal(task.stale, true, id);
    assert.equal(task.mode, null, id);
    assert.equal(activeIds(snapshot).includes(id), false, id);
  }
  // No newer same-agent sibling and not a rework target: the issue must survive.
  const keep = snapshot.tasks.find(item => item.id === 'sl:needs-keep');
  assert.ok(keep);
  assert.notEqual(keep.stale, true);
  assert.equal(keep.mode, 'needs');
  const retry = snapshot.tasks.find(item => item.id === 'sl:retry-new');
  assert.equal(retry.reworkOf, null);
  const rework = snapshot.tasks.find(item => item.id === 'sl:rework-new');
  assert.equal(rework.reworkOf, 'rework-target');
});

test('en 仓库扫描 Projects/Inbox、Summary.md 并提供英文标签', async t => {
  const f = boardFixture(t, 'en');
  const alpha = path.join(f.root, 'Projects/Alpha');
  fs.mkdirSync(alpha, { recursive: true });
  fs.writeFileSync(path.join(alpha, 'Summary.md'),
    '---\nsource: python\ntask_id: en-1\nraw_key: by-id/en-1\nagent: codex\nstatus: in_progress\n' +
    'title: English task\nproject: Alpha\n---\n');
  fs.writeFileSync(path.join(alpha, 'Transcript.md'), '# Transcript\n');
  fs.writeFileSync(path.join(alpha, 'ad-en.1_Card.md'),
    '---\nsource: sharelane\ntask_id: en-2\nagent: claude\nstatus: queued\ntitle: Card task\n---\n' +
    '# Progress & Interactions\n\n- one\n');
  fs.writeFileSync(path.join(f.root, 'Inbox/ad-in.1_Idea.md'),
    '---\nsource: sharelane\ntask_id: en-3\nagent: dsh\nstatus: queued\ntitle: Inbox idea\n---\n');
  const raw = path.join(f.root, '.agentdeck/raw/Projects/Alpha');
  fs.mkdirSync(raw, { recursive: true });
  fs.writeFileSync(path.join(raw, 'en-1.run.json'), JSON.stringify({
    pid: process.pid, run_id: 'en-1', task_id: 'en-1', agent: 'codex', round: 1, state: 'running',
    started_at: new Date().toISOString(), transcript: 'Projects/Alpha/Transcript.md'
  }));
  f.db.close();

  assert.equal(detectLang(f.root), 'en');
  const snapshot = f.store.snapshot();
  assert.equal(snapshot.lang, 'en');
  const codex = snapshot.actors.find(actor => actor.agent === 'codex');
  assert.equal(codex.label, 'Working');
  assert.equal(codex.mode, 'work');
  const card = snapshot.tasks.find(task => task.code === 'ad-en.1');
  assert.ok(card);
  assert.equal(card.interactionAnchor, '#Progress & Interactions');
  const boxed = snapshot.tasks.find(task => task.code === 'ad-in.1');
  assert.ok(boxed, 'Inbox/ is scanned in en vaults');
  const merged = snapshot.tasks.find(task => task.task_id === 'en-1');
  assert.match(merged.card || '', /Projects\/Alpha\/Summary\.md$/);
  assert.match(merged.transcript || '', /Projects\/Alpha\/Transcript\.md$/);
  assert.deepEqual(snapshot.actors.map(actor => actor.name), ['gemini', 'codex', 'claude', 'dsh']);

  const view = await officeView(snapshot);
  assert.equal(view.lang, 'en');
  view.showActor('codex');
  const texts = [];
  (function walk(el) {
    if (!el || typeof el !== 'object') return;
    if (el.textContent) texts.push(el.textContent);
    for (const c of el.children || []) walk(c);
  })(view.details);
  assert.ok(texts.includes('Running'), 'main.js renders en status badges');
  assert.match(view.status.textContent, /working/);
  assert.equal(texts.filter(text => /[\u4e00-\u9fff]/.test(text)).length, 0,
    'en office detail panel keeps no hardcoded Chinese');

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-office-lang-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  assert.equal(detectLang(empty), 'zh', 'no vault markers defaults to zh');
});

// --- card numbering policy, dotted rework codes, en telemetry & UI labels ---

const CJK = /[\u4e00-\u9fff]/;

function makeDoc() {
  const doc = {
    createElement(tag) { return makeElement(tag); },
    createElementNS(_ns, tag) { return makeElement(tag); },
    defaultView: { addEventListener() {}, removeEventListener() {}, ResizeObserver: class { observe() {} disconnect() {} } }
  };
  function makeElement(tag) {
    const el = {
      tag, ownerDocument: doc, dataset: {}, style: {}, children: [], textContent: '', className: '',
      classList: { add() {}, remove() {}, toggle() {} },
      empty() { el.children.length = 0; },
      append(...items) { el.children.push(...items); },
      appendChild(item) { el.children.push(item); return item; },
      replaceChildren() { el.children.length = 0; },
      attributes: new Map(),
      setAttribute(name, value) { el.attributes.set(name, String(value)); },
      getAttribute(name) { return el.attributes.get(name); },
      removeAttribute(name) { el.attributes.delete(name); },
      removeEventListener() {},
      contains() { return false; },
      addEventListener() {},
      getBoundingClientRect: () => ({ width: 300, left: 0 }),
      offsetWidth: 40, offsetHeight: 40, clientWidth: 300, clientHeight: 150,
      scrollHeight: 0, scrollTop: 0
    };
    return el;
  }
  return doc;
}

function walkText(root) {
  const texts = [];
  (function walk(el) {
    if (!el || typeof el !== 'object') return;
    if (typeof el.textContent === 'string' && el.textContent) texts.push(el.textContent);
    for (const child of el.children || []) walk(child);
  })(root);
  return texts;
}

function renderTelemetryView(runs, lang = 'en') {
  const doc = makeDoc();
  const { createTelemetryView } = require('../.obsidian/plugins/deck-office/telemetry-view.js');
  const TelemetryView = createTelemetryView(class {});
  const view = new TelemetryView({}, { lang });
  view.contentEl = doc.createElement('div');
  view.latest = { lang, telemetry: { runs } };
  view.render();
  return walkText(view.contentEl);
}

function writePolicy(root, numbering) {
  fs.mkdirSync(path.join(root, '.agentdeck/state'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agentdeck/state/card-policy.json'),
    JSON.stringify({ version: 1, mode: 'enforce', numbering }, null, 2));
}

function telemetryDb(root) {
  const db = new DatabaseSync(path.join(root, '.agentdeck/state', 'agentdeck.db'));
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      parent_id TEXT,
      no_card INTEGER NOT NULL DEFAULT 0,
      reassignments INTEGER NOT NULL DEFAULT 0,
      rework_of TEXT,
      title TEXT,
      project_name TEXT,
      observed_model TEXT,
      model_override TEXT,
      mirror_path TEXT,
      task_file TEXT NOT NULL,
      log_path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      resumed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      usage_json TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
  `);
  return db;
}

test('SQL task logs resolve from the tasks directory or the vault root', (t) => {
  const f = fixture(t);
  const stateLog = '.agentdeck/state/tasks/state.log';
  const relativeRawLog = '.agentdeck/raw/by-id/task-relative/dispatch.log';
  const absoluteRawLog = '.agentdeck/raw/by-id/task-absolute/dispatch.log';
  const fallbackLog = '.agentdeck/state/tasks/task-fallback.log';
  const outsideLog = `${f.root}-outside.log`;
  fs.writeFileSync(outsideLog, 'outside the vault', { flag: 'wx' });
  t.after(() => fs.unlinkSync(outsideLog));

  for (const relative of [stateLog, relativeRawLog, absoluteRawLog, fallbackLog]) {
    const file = path.join(f.root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'task log');
  }

  const cases = [
    ['task-state', 'state.log', stateLog],
    ['task-relative', relativeRawLog, relativeRawLog],
    ['task-absolute', path.join(f.root, absoluteRawLog), absoluteRawLog],
    ['task-outside', outsideLog, null],
    ['task-traversal', path.relative(f.root, outsideLog), null],
    ['task-fallback', '', fallbackLog],
  ];
  const now = new Date().toISOString();
  const db = telemetryDb(f.root);
  try {
    const insert = db.prepare(`INSERT INTO tasks
      (id, agent, prompt, status, task_file, log_path, created_at, updated_at)
      VALUES (?, 'codex', 'p', 'completed', 't.md', ?, ?, ?)`);
    for (const [id, entry] of cases) insert.run(id, entry, now, now);
  } finally {
    db.close();
  }

  const { tasks } = f.store.snapshot();
  for (const [id, , expected] of cases) {
    assert.equal(tasks.find(task => task.id === `sl:${id}`)?.log, expected, id);
  }
});

test('card-policy numbering 支持自定义前缀与 legacy 前缀，短号保留完整点号编号', t => {
  const f = fixture(t);
  writePolicy(f.root, { prefix: 'ah', acceptedPrefixes: ['ad', 'beads'] });
  const store = new OfficeStore(f.root, { quota: false });
  t.after(() => store.close());
  const card = (name, body) => fs.writeFileSync(path.join(f.root, '其他任务', name), body);
  card('ah-ex.7.5.10_实验十.md',
    '---\nsource: sharelane\ntask_id: t-ah-10\nagent: dsh\nstatus: queued\ntitle: ah 实验十\n---\n');
  card('ad-legacy_旧卡.md',
    '---\nsource: sharelane\ntask_id: t-ad-legacy\nagent: dsh\nstatus: queued\ntitle: ad 旧卡\n---\n');
  card('zz-skip_未登记前缀.md',
    '---\nsource: sharelane\ntask_id: t-zz\nagent: dsh\nstatus: queued\ntitle: 未登记前缀\n---\n');

  const snap = store.snapshot();
  const byId = new Map(snap.tasks.map(task => [task.task_id, task]));
  assert.equal(store.numbering.prefix, 'ah');
  assert.deepEqual(store.numbering.acceptedPrefixes, ['ad', 'beads']);
  assert.equal(byId.get('t-ah-10').code, 'ah-ex.7.5.10', 'active prefix parses full dotted code');
  assert.equal(byId.get('t-ad-legacy').code, 'ad-legacy', 'accepted legacy prefix still parses');
  assert.equal(byId.get('t-zz').code, undefined, 'unlisted prefix is not a card code');

  // Absent policy keeps the shipped ad/ah defaults.
  const plain = boardFixture(t);
  plain.db.close();
  assert.equal(plain.store.numbering.prefix, 'ad');
  assert.deepEqual(plain.store.numbering.acceptedPrefixes, ['ah']);
});

test('rework_of 引用完整点号短号时按叶子单元合并首通率', t => {
  const f = fixture(t);
  const t0 = new Date(Date.now() - 300_000).toISOString();
  const t1 = new Date(Date.now() - 200_000).toISOString();
  const t2 = new Date(Date.now() - 100_000).toISOString();
  const db = telemetryDb(f.root);
  const insertTask = db.prepare(`INSERT INTO tasks
    (id, agent, prompt, status, parent_id, no_card, rework_of, title, mirror_path,
     task_file, log_path, created_at, finished_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 't.md', 'l.log', ?, ?, ?)`);
  insertTask.run('p-unit', 'antigravity', 'orchestrate', 'closed', null, 0, null, 'Unit', null, t0, t2, t2);
  insertTask.run('unit-target', 'claude', 'work', 'failed', 'p-unit', 1, null, 'Work',
    '项目/Example Project/ad-ex.7.5.10_实验十.md', t0, t1, t1);
  insertTask.run('unit-redo', 'dsh', 'rework', 'completed', 'p-unit', 1, 'ad-ex.7.5.10', 'Work', null, t1, t2, t2);
  const insertRun = db.prepare(`INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  insertRun.run('unit-target', 'claude', 'claude-sonnet-5-5-high', 'high', 'failed', t0, t1);
  insertRun.run('unit-redo', 'dsh', 'deepseek-v4.1-flash', 'default', 'completed', t1, t2);
  db.close();

  const runs = f.store.snapshot().telemetry?.runs || [];
  const redo = runs.find(run => run.agent === 'dsh');
  assert.ok(redo, 'rework run is reported');
  assert.equal(redo.firstPassScore, 0.5,
    'full dotted ad-ex.7.5.10 resolves to its task, so the rework pair scores 1/2');
});

test('en 仓库 Projects/<name>/ 与 Inbox/ 归属遥测项目，缺少项目时不再落回中文其他任务', t => {
  const f = boardFixture(t, 'en');
  f.db.exec(`CREATE TABLE task_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, agent TEXT NOT NULL,
    model TEXT, effort TEXT, resumed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
    usage_json TEXT, started_at TEXT NOT NULL, finished_at TEXT)`);
  const now = new Date().toISOString();
  f.insert({
    id: 'en-path-1', agent: 'codex', status: 'completed', updated_at: now,
    mirror_path: 'Projects/Example Project/ad-ex.42_Telemetry.md'
  });
  f.insert({ id: 'en-inbox-1', agent: 'dsh', status: 'completed', updated_at: now });
  const insertRun = f.db.prepare(`INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at)
    VALUES (?, ?, ?, ?, 'completed', ?, ?)`);
  insertRun.run('en-path-1', 'codex', 'gpt-6.2-sol', 'high', now, now);
  insertRun.run('en-inbox-1', 'dsh', 'deepseek-v4.1-flash', 'default', now, now);
  f.db.close();

  const runs = f.store.snapshot().telemetry?.runs || [];
  assert.equal(runs.find(run => run.agent === 'codex').project, 'Example Project',
    'Projects/<name>/ mirror path supplies the project');
  assert.equal(runs.find(run => run.agent === 'dsh').project, 'Inbox',
    'unknown project falls back to the en inbox label');
});

test('telemetry 用运行身份去重 sql/raw 同一轮，并吸收无卡片的独立 Python 清单', t => {
  const f = fixture(t);
  const started = new Date(Date.now() - 120_000).toISOString();
  const finished = new Date(Date.now() - 60_000).toISOString();
  const db = telemetryDb(f.root);
  db.prepare(`INSERT INTO tasks
    (id, agent, prompt, status, task_file, log_path, created_at, updated_at)
    VALUES ('dedup-1', 'codex', 'p', 'completed', 't.md', 'l.log', ?, ?)`).run(started, finished);
  db.prepare(`INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at)
    VALUES ('dedup-1', 'codex', 'gpt-6.2-sol', 'high', 'completed', ?, ?)`).run(started, finished);
  db.close();

  const sqlManifest = path.join(f.root, '.agentdeck/raw/by-id/dedup-1');
  fs.mkdirSync(sqlManifest, { recursive: true });
  fs.writeFileSync(path.join(sqlManifest, 'one.run.json'), JSON.stringify({
    run_id: 'one', task_id: 'dedup-1', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high',
    round: 1, state: 'completed', started_at: started, finished_at: finished
  }));
  // A standalone Python run with no card and no SQL row must still reach telemetry.
  const standalone = path.join(f.root, '.agentdeck/raw/by-id/standalone-1');
  fs.mkdirSync(standalone, { recursive: true });
  fs.writeFileSync(path.join(standalone, 'standalone.run.json'), JSON.stringify({
    run_id: 'standalone', task_id: 'standalone-1', agent: 'dsh', model: 'deepseek-v4.1-flash',
    round: 1, state: 'completed', started_at: started, finished_at: finished,
    project_name: 'Example Project'
  }));

  const runs = f.store.snapshot().telemetry?.runs || [];
  assert.equal(runs.filter(run => run.agent === 'codex').length, 1,
    'the mirrored manifest does not double count the SQL run');
  const orphan = runs.find(run => run.agent === 'dsh');
  assert.ok(orphan, 'standalone manifest is discovered without a card');
  assert.equal(orphan.project, 'Example Project');
  assert.equal(orphan.durationSec, 60);
});

test('main.js 遥测视图与 office-canvas 中英文标签和评分覆盖说明', t => {
  const previousDay = new Date(Date.now() + 8 * 3_600_000 - 86_400_000).toISOString().slice(0, 10);
  const runs = [
    { day: previousDay, project: 'Example Project', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', ok: true, firstPass: true, firstPassScore: 1, inputTokens: 1000, cachedTokens: 600, durationSec: 12 },
    { day: previousDay, project: 'Example Project', agent: 'dsh', model: 'deepseek-v4.1-flash', effort: 'default', ok: false, firstPass: false, firstPassScore: 0, inputTokens: 500, cachedTokens: 0, durationSec: 20 },
  ];
  const en = renderTelemetryView(runs, 'en');
  for (const label of ['All projects', '7d', '14d', '30d', 'Calls', '2', 'First-pass score', '50%', 'Cache', '40%',
    'Model mix', 'gpt-6.2-sol', 'deepseek-v4.1-flash', '100%', '0%']) {
    assert.ok(en.includes(label), label + ' missing from ' + en.join(' | '));
  }
  assert.equal(en.filter(text => CJK.test(text)).length, 0, 'English telemetry uses English copy');
  assert.ok(renderTelemetryView([], 'en').includes('No telemetry in this range'));

  const zh = renderTelemetryView(runs, 'zh');
  for (const label of ['全部项目', '调用', '首通得分', '缓存占比', '模型分布', '2', '1 次', '50%', '100%']) {
    assert.ok(zh.includes(label), label + ' missing from ' + zh.join(' | '));
  }

  assert.ok(en.some(text => text.includes('2 of 2 calls scored')));
  assert.ok(zh.some(text => text.includes('2 次调用中有 2 条评分')));
  const missingCache = renderTelemetryView([runs[0], { ...runs[1], cachedTokens: null }], 'zh');
  assert.ok(missingCache.includes('60%'));
  assert.ok(missingCache.some(text => text.includes('缓存记录 1/2')));
  assert.ok(missingCache.some(text => text.includes('完成 1/2')));
  const partial = renderTelemetryView([...runs, { ...runs[0], firstPass: null, firstPassScore: null }], 'zh');
  assert.ok(partial.some(text => text.includes('3 次调用中有 2 条评分（67%）')));

  const canvasArt = require('../.obsidian/plugins/deck-office/office-canvas.js');
  assert.equal(canvasArt.logLine('{"type":"turn.started"}', 'en'), 'Round started');
  assert.equal(canvasArt.logLine('{"type":"turn.completed","usage":{"output_tokens":12}}', 'en'),
    'Round complete · output 12 tokens');
  assert.equal(canvasArt.logLine('{"type":"item.completed","item":{"type":"mcp_tool_call","server":"deck","tool":"search"}}', 'en'),
    'Tool · deck / search');
  assert.equal(canvasArt.logLine('{"type":"turn.started"}'), '本轮开始');
  assert.equal(canvasArt.parallelLabel({ workload: { parallel: 2, attention: 1 } }, 'en'),
    'Parallel 2 · 1 need attention');
  assert.equal(canvasArt.parallelLabel({ workload: { parallel: 2, attention: 1 } }),
    '并行 2 项 · 1 项待处理');
});

test('已删除 Python 卡片的 SQLite 孤儿镜像记录不再占工位，但重命名卡片、活进程与 no_card 仍保留', (t) => {
  const f = fixture(t);
  const db = f.db();
  db.exec('ALTER TABLE tasks ADD COLUMN task_file TEXT; ALTER TABLE tasks ADD COLUMN worker_pid INTEGER; ALTER TABLE tasks ADD COLUMN no_card INTEGER');
  db.exec("UPDATE tasks SET status='closed' WHERE id='old'");

  const now = new Date().toISOString();
  const insert = db.prepare(
    'INSERT INTO tasks(id,agent,status,title,updated_at,mirror_path,task_file,worker_pid,no_card) VALUES (?,?,?,?,?,?,?,?,?)'
  );
  insert.run('orphan-1', 'antigravity', 'running', '已删卡孤儿', now, '其他任务/ad-dead_已删卡.md', path.join(f.root, '.agentdeck/raw/by-id/orphan-1/task.json'), null, 0);
  insert.run('moved-1', 'antigravity', 'running', '改名卡', now, '其他任务/ad-old_旧路径.md', path.join(f.root, '.agentdeck/raw/by-id/moved-1/task.json'), null, 0);
  insert.run('live-pid', 'antigravity', 'running', '活进程', now, '其他任务/ad-live_活进程.md', path.join(f.root, '.agentdeck/raw/by-id/live-pid/task.json'), process.pid, 0);
  insert.run('slice-1', 'antigravity', 'running', '子切片', now, '其他任务/ad-slice_子切片.md', path.join(f.root, '.agentdeck/raw/by-id/slice-1/task.json'), null, 1);
  db.close();

  fs.writeFileSync(
    path.join(f.root, '其他任务/ad-new_新路径.md'),
    '---\nsource: python\ntask_id: moved-1\nraw_key: by-id/moved-1\nstatus: in_progress\nagent: antigravity\ntitle: 改名卡\n---\n'
  );

  const snap = f.store.snapshot();
  assert.equal(snap.tasks.some((x) => x.task_id === 'orphan-1'), false);
  assert.equal(snap.tasks.some((x) => x.task_id === 'moved-1'), true);
  assert.equal(snap.tasks.some((x) => x.task_id === 'live-pid'), true);
  assert.equal(snap.tasks.some((x) => x.task_id === 'slice-1'), true);

  const f2 = fixture(t);
  const db2 = f2.db();
  db2.exec('ALTER TABLE tasks ADD COLUMN task_file TEXT; ALTER TABLE tasks ADD COLUMN worker_pid INTEGER; ALTER TABLE tasks ADD COLUMN no_card INTEGER');
  db2.exec("UPDATE tasks SET status='closed' WHERE id='old'");
  db2.prepare(
    'INSERT INTO tasks(id,agent,status,title,updated_at,mirror_path,task_file,worker_pid,no_card) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run('orphan-1', 'antigravity', 'running', '已删卡孤儿', now, '其他任务/ad-dead_已删卡.md', path.join(f2.root, '.agentdeck/raw/by-id/orphan-1/task.json'), null, 0);
  db2.close();

  const snap2 = f2.store.snapshot();
  const gemini = snap2.actors.find((a) => a.name === 'gemini');
  assert.ok(gemini);
  assert.equal(gemini.zone, 'lounge');
  assert.equal(gemini.workload.parallel, 0);
});

test('项目枢纽与子枢纽不进入当前任务、计数、提醒或工位，普通叶子卡仍计数', (t) => {
  const f = fixture(t), db = f.db();
  db.exec('ALTER TABLE tasks ADD COLUMN task_file TEXT; ALTER TABLE tasks ADD COLUMN worker_pid INTEGER; ALTER TABLE tasks ADD COLUMN no_card INTEGER');
  db.exec("UPDATE tasks SET status='closed' WHERE id='old'");
  db.exec([
    'CREATE TABLE staged_commands (id TEXT PRIMARY KEY, task_id TEXT, command TEXT, cwd TEXT, purpose TEXT, created_at TEXT, status TEXT)',
    'CREATE TABLE notices (id INTEGER PRIMARY KEY, task_id TEXT, kind TEXT, message TEXT, created_at TEXT, delivered_at TEXT)',
  ].join(';'));
  const now = new Date().toISOString();
  const projectDir = path.join(f.root, '项目', 'Hub Project');
  fs.mkdirSync(projectDir, { recursive: true });
  const write = (name, body) => fs.writeFileSync(path.join(projectDir, name), body);
  write('Hub Project.md', '---\nad_type: project_hub\nproject: Hub Project\ntask_id: hub-office\n---\n');
  write('ad-hp.1_Active Sub Hub.md',
    '---\nad_type: sub_hub\nproject: Hub Project\ntask_id: sub-active\ncode: ad-hp.1\nstatus: active\nagent: codex\n---\n\n'
    + '<div class="ad-header"><span class="ad-code">ad-hp.1</span> '
    + '<span class="ad-title">Active Sub Hub</span> <span class="ad-hub-role ad-hub-role-coordinator">统筹</span></div>\n\n'
    + '> [!ad-goal] 定位与目标\n\n'
    + '## 直属目录\n\n'
    + '- <span class="ad-hub-role ad-hub-role-task">执行</span> <span class="ad-code">ad-hp.3</span> [[项目/Hub Project/ad-hp.3_Leaf|叶子任务]]\n');
  write('ad-hp.2_Archived Sub Hub.md',
    '---\nad_type: sub_hub\nproject: Hub Project\ntask_id: sub-archived\ncode: ad-hp.2\nstatus: archived\nagent: codex\n---\n');
  write('ad-hp.3_Leaf.md',
    '---\ntask_id: leaf-1\nproject: Hub Project\ncode: ad-hp.3\ntitle: 叶子任务\nstatus: in_progress\nagent: codex\nupdated_at: '
    + now + '\n---\n\n# Progress\n');

  // Legacy SQLite rows bound to coordinator cards would look like running work without the hub filter.
  const insertTask = db.prepare(
    'INSERT INTO tasks(id,agent,status,title,updated_at,mirror_path,task_file,worker_pid,no_card) VALUES (?,?,?,?,?,?,?,?,?)'
  );
  insertTask.run('hub-office', 'codex', 'running', '项目枢纽', now, '项目/Hub Project/Hub Project.md', null, null, 0);
  insertTask.run('sub-active', 'codex', 'running', '活跃子枢纽', now, '项目/Hub Project/ad-hp.1_Active Sub Hub.md', null, null, 0);
  insertTask.run('sub-archived', 'codex', 'running', '归档子枢纽', now, '项目/Hub Project/ad-hp.2_Archived Sub Hub.md', null, null, 0);
  insertTask.run('leaf-1', 'codex', 'running', '叶子任务', now, '项目/Hub Project/ad-hp.3_Leaf.md', null, process.pid, 0);
  const insertCommand = db.prepare('INSERT INTO staged_commands VALUES (?,?,?,?,?,?,?)');
  insertCommand.run('cmd-sub', 'sub-active', 'echo sub', '.', '子枢纽命令', now, 'staged');
  insertCommand.run('cmd-leaf', 'leaf-1', 'echo leaf', '.', '叶子命令', now, 'staged');
  const insertNotice = db.prepare('INSERT INTO notices VALUES (?,?,?,?,?,NULL)');
  insertNotice.run(1, null, 'web_handoff', JSON.stringify({ cardCode: 'ad-hp.1' }), now);
  insertNotice.run(2, null, 'web_handoff', JSON.stringify({ cardCode: 'ad-hp.2' }), now);
  insertNotice.run(3, null, 'web_handoff', JSON.stringify({ cardCode: 'ad-hp.3', summary: '叶子交接' }), now);
  db.close();

  const snap = f.store.snapshot();
  const coordinatorIds = ['hub-office', 'sub-active', 'sub-archived'];
  for (const id of coordinatorIds) {
    assert.equal(snap.tasks.some((task) => task.task_id === id), false, id + ' surfaced as a task');
  }
  assert.equal(snap.tasks.some((task) => task.task_id === 'leaf-1'), true);

  const workbench = snap.workbench;
  assert.deepEqual(workbench.current.map(({ code }) => code), ['ad-hp.3']);
  assert.equal(workbench.current.some(({ code, taskId }) =>
    ['ad-hp.1', 'ad-hp.2'].includes(code) || coordinatorIds.includes(taskId)), false);
  const project = workbench.projects.find(({ name }) => name === 'Hub Project');
  assert.equal(project.hub, '项目/Hub Project/Hub Project.md');
  assert.deepEqual(project.counts, {
    in_progress: 0, async: 0, open: 0, blocked: 0, deferred: 0, completed: 0, attention: 1, delivered: 0,
  });
  assert.equal(project.current, 1);
  assert.equal(workbench.totals.in_progress, 0, 'handoff belongs to one group only');
  assert.equal(workbench.totals.attention, 1, 'the leaf handoff alert still counts');
  assert.equal(workbench.totals.commands, 1);

  assert.deepEqual(snap.pendingAlerts.stagedCommands.map(({ taskId }) => taskId), ['leaf-1']);
  assert.deepEqual(snap.pendingAlerts.handoffs.map(({ code }) => code), ['ad-hp.3']);

  const codex = snap.actors.find(({ agent }) => agent === 'codex');
  assert.deepEqual([codex.zone, codex.mode], ['work', 'work']);
  assert.deepEqual(codex.activeTasks.map(({ task_id }) => task_id), ['leaf-1']);
  assert.deepEqual(snap.actors.filter(({ zone }) => zone === 'work').map(({ agent }) => agent), ['codex']);
  for (const actor of snap.actors) {
    for (const task of [...actor.activeTasks, ...actor.tasks]) {
      assert.equal(coordinatorIds.includes(task.task_id), false, actor.agent + ' seated ' + task.task_id);
    }
  }
});

test('workbench separates pending, deferred, history and explicit GPU wait', () => {
  const { buildWorkbench } = require('../.obsidian/plugins/deck-office/workbench.cjs');
  const entries = [
    ['completed', 'passed'], ['closed', 'pending'], ['cancelled', 'failed'],
    ['completed', 'pending'], ['paused', 'failed'], ['async'], ['running'],
    ['blocked', 'pending'], ['todo'], ['completed', 'failed'],
  ].map(([status, review_status], i) => ({
    file: 'Projects/X/' + i + '.md', modified: 100,
    data: { status, review_status, task_id: String(i), needs_decision: i === 7 },
  }));
  const result = buildWorkbench({ entries, now: 101, timestamp: () => 100, taskCode: () => '',
    pendingAlerts: { handoffs: [], stagedCommands: [] } });
  assert.deepEqual(result.recent.map(t => t.taskId), ['0', '1']);
  assert.deepEqual(result.history.map(t => t.taskId), ['0', '1', '2']);
  assert.deepEqual(result.deferred.map(t => t.taskId), ['4']);
  assert.deepEqual(result.current.map(t => t.reason || t.group).sort(),
    ['acceptance', 'async', 'decision', 'in_progress', 'open', 'review_failed']);
  assert.equal(result.totals.attention, 3);
});


test('16.8.2 and 16.8.4: SQL mirrors and expired runs cannot light Codex or inherit its old clock', t => {
  const f = fixture(t), db = f.db();
  db.exec("ALTER TABLE tasks ADD COLUMN started_at TEXT; ALTER TABLE tasks ADD COLUMN worker_pid INTEGER;");
  db.exec("UPDATE tasks SET status='running', started_at='2026-12-14T14:50:15Z'; INSERT INTO tasks(id,agent,status) VALUES ('four','codex','running')");
  db.close();
  const now = Date.parse('2026-12-14T16:27:20Z');
  const store = new OfficeStore(f.root, { quota:false, now: () => now });
  t.after(() => store.close());
  addExecutionRun(f.root, 'four', 'codex', {now:'2026-12-14T15:28:15Z'});
  f.run('running', {pid:null, sender:''});
  const snap = store.snapshot();
  assert.equal(snap.actors[1].workload.parallel, 0);
  assert.equal(snap.actors[1].mode, 'idle');
  assert.ok(snap.tasks.every(task => !task.executionActive && task.mode !== 'work' && !task.pulse));
  addExecutionRun(f.root, 'old', 'dsh', {now:new Date(now-30000).toISOString()});
  addExecutionRun(f.root, 'old', 'claude', {now:new Date(now-80000).toISOString()});
  const actors = store.snapshot().actors;
  assert.equal(actors[1].workload.parallel, 0);
  assert.equal(actors[2].pulse.elapsedMs, 80000);
  assert.equal(actors[3].pulse.elapsedMs, 30000);
});

test('only fresh explicit review lights the reviewer on completed/pending', t => {
  const f = fixture(t);
  const card = writeSelfManagedCard(f.root, 'review-task', 'codex', 'completed');
  const file = path.join(f.root, card);
  fs.writeFileSync(file, fs.readFileSync(file,'utf8').replace('status: completed','status: completed\nreview_status: pending'));
  addExecutionRun(f.root, 'review-task','codex');
  addExecutionRun(f.root, 'review-task','dsh',{kind:'review'});
  const snap=f.store.snapshot();
  assert.equal(snap.actors[1].workload.parallel,0);
  assert.equal(snap.actors[3].workload.parallel,1);
  assert.equal(snap.actors[3].label,'复审中');
  assert.ok(snap.workbench.current.some(task => task.executionActive));
});

test('DeckOffice plugin changeCardStatus updates card, SQLite, selfWriteGuard, and returns stale chunks on closure', async t => {
  const f = boardFixture(t, 'zh');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-office-ws-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'app.ts'), 'export const ok = true;\n', 'utf8');
  const ctxDir = path.join(workspace, '.agentdeck', 'state', 'context');
  fs.mkdirSync(ctxDir, { recursive: true });
  fs.writeFileSync(path.join(ctxDir, 'MAP.md'), '# MAP\n', 'utf8');
  fs.writeFileSync(path.join(ctxDir, 'sample.md'), [
    '---',
    'title: Sample Architecture',
    'read-when: Updating app.ts',
    'covers-files: ["src/*.ts"]',
    'updated-at: 2026-12-15T00:00:00Z',
    '---',
    '# Sample',
  ].join('\n'), 'utf8');

  const relCard = '项目/AgentDeck/ad-dk.88_CloseTest.md';
  const absCard = path.join(f.root, relCard);
  fs.mkdirSync(path.dirname(absCard), { recursive: true });
  const initialCard = [
    '---',
    'cssclasses:',
    '  - ad-card',
    'source: python',
    'task_id: task-close-88',
    'code: ad-dk.88',
    'title: 结案联动测试',
    'project: AgentDeck',
    'status: "completed"',
    'agent: "codex"',
    `workspace: ${workspace.replaceAll('\\', '/')}`,
    'updated_at: "2026-12-15 12:00:00"',
    '---',
    '<div class="ad-header"><span class="ad-code">ad-dk.88</span><span class="ad-title">结案联动测试</span></div>',
    '',
    '<!-- ad:meta -->',
    '<div class="ad-meta" data-focus="next" data-status="completed"><span title=""><b>项目</b> AgentDeck</span><span title=""><b>状态</b> 待验收</span><span title=""><b>更新</b> 12-15 12:00</span></div>',
    '<!-- /ad:meta -->',
    '',
    '<!-- ad:done -->',
    '- Updated `src/app.ts` handler.',
    '<!-- /ad:done -->',
    '',
    '# 进展与执行记录',
    '',
    '<!-- ad:interactions -->',
    '',
    '## 2026-12-15 12:00:00',
    '',
    '- Initial completion',
    '',
    '> [!ad-model] model',
    '> `codex`',
    '',
  ].join('\n');
  fs.writeFileSync(absCard, initialCard, 'utf8');
  f.insert({ id: 'task-close-88', status: 'completed', changed_files_json: '["src/app.ts"]', mirror_path: relCard });
  f.db.close();

  class TFile { constructor(file) { this.path = file; this.extension = 'md'; } }
  class FileSystemAdapter { getBasePath() { return f.root; } }
  class ItemView { constructor(leaf) { this.app = leaf?.app; } }
  class Plugin {
    async loadData() { return { officeInitialized: true }; }
    async saveData() {}
    registerView() {}
    registerMarkdownCodeBlockProcessor() {}
    registerMarkdownPostProcessor() {}
    addCommand() {}
    registerDomEvent() {}
    registerEvent() {}
    register() {}
  }
  const notices = [];
  class Notice { constructor(message, duration) { notices.push([message, duration]); } }

  const Module = require('node:module');
  const load = Module._load;
  const previousWindow = global.window;
  global.window = {};
  t.after(() => { if (previousWindow) global.window = previousWindow; else delete global.window; });
  Module._load = function (request, ...args) {
    if (request === 'obsidian') {
      return { Plugin, ItemView, Notice, TFile, FileSystemAdapter, MarkdownRenderChild: class { register() {} registerEvent() {} }, setIcon() {} };
    }
    if (request === './office-canvas.js') {
      return { loadAtlas: () => ({ ready: Promise.resolve() }), portrait: doc => doc.createElement('canvas') };
    }
    return load.call(this, request, ...args);
  };

  const main = require.resolve('../.obsidian/plugins/deck-office/main.js');
  let plugin;
  try {
    const Office = require(main);
    plugin = new Office();
    plugin.app = {
      vault: {
        adapter: new FileSystemAdapter(),
        getAbstractFileByPath: file => fs.existsSync(path.join(f.root, file)) ? new TFile(file) : null,
        read: async file => fs.readFileSync(path.join(f.root, file.path), 'utf8'),
        modify: async (file, next) => fs.writeFileSync(path.join(f.root, file.path), next, 'utf8'),
        getMarkdownFiles: () => [new TFile(relCard)],
        on() {},
      },
      metadataCache: { on() {}, getFileCache() { return null; } },
      workspace: { on() {}, onLayoutReady() {}, getLeavesOfType: () => [], getActiveFile: () => null },
    };
    plugin.manifest = { dir: path.dirname(main) };
    await plugin.onload();
  } finally {
    Module._load = load;
    delete require.cache[main];
  }
  t.after(() => {
    plugin.quitting = true;
    clearTimeout(plugin.manualRefreshTimer);
    plugin.stopWorker?.();
    if (plugin.workerURL) URL.revokeObjectURL(plugin.workerURL);
  });

  assert.ok(plugin.cardActions, 'plugin loads card-actions.cjs');
  assert.ok(plugin.selfWriteGuard, 'plugin initializes selfWriteGuard');

  const cardFile = new TFile(relCard);
  const res = await plugin.changeCardStatus(cardFile, 'closed');
  assert.equal(res.changed, true);
  assert.equal(res.oldStatus, 'completed');
  assert.equal(res.newStatus, 'closed');
  assert.equal(plugin.selfWriteGuard.isSuppressed(relCard), true);
  assert.ok(Array.isArray(res.staleChunks) && res.staleChunks.some(c => c.id === 'sample'));

  const updatedText = fs.readFileSync(absCard, 'utf8');
  assert.match(updatedText, /^status: "closed"/m);
  assert.match(updatedText, /data-status="closed"/);
  assert.match(updatedText, /- 人工状态变更：`completed` → `closed`（待验收 → 已结案）/);
  assert.doesNotMatch(updatedText, /<!-- ad:status -->/);
  assert.doesNotMatch(updatedText, /<!-- ad:retained -->/);

  const verifyDb = new DatabaseSync(f.file);
  const row = verifyDb.prepare('SELECT status FROM tasks WHERE id = ?').get('task-close-88');
  verifyDb.close();
  assert.equal(row.status, 'closed');
  assert.ok(notices.some(([msg]) => String(msg).includes('Sample Architecture')));
});

