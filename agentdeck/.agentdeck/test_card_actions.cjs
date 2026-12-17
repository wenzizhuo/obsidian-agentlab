'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const {
  TASK_STATUSES,
  SUB_HUB_STATUSES,
  statusOptionsForCard,
  applyCardStatusChange,
  syncStatusToSqlite,
  findStaleContextChunks,
  transitionCardFile,
  createSelfWriteGuard,
} = require('../.obsidian/plugins/deck-office/card-actions.cjs');

function makeTempVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-card-actions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function sampleTaskCard({ status = 'completed', handoffPending = false, crlf = false, extraHistory = true } = {}) {
  const lines = [
    '---',
    'cssclasses:',
    '  - ad-card',
    'source: python',
    'task_id: task-123',
    'code: ad-dk.9',
    'title: 测试任务卡',
    'project: AgentDeck',
    `status: "${status}"`,
    'review_status: "pending"',
    'agent: "codex"',
    ...(handoffPending ? ['handoff_pending: "codex"'] : []),
    'workspace: D:/Example/Repo',
    'updated_at: "2026-12-15 10:00:00"',
    '---',
    '<div class="ad-header"><span class="ad-code">ad-dk.9</span><span class="ad-title">测试任务卡</span></div>',
    '',
    '<!-- ad:meta -->',
    `<div class="ad-meta" data-focus="next" data-status="${status}"><span title=""><b>项目</b> AgentDeck</span><span title=""><b>状态</b> 待验收</span><span title=""><b>更新</b> 12-15 10:00</span><span title="D:/Example/Repo"><b>工作区</b> Repo</span></div>`,
    '<!-- /ad:meta -->',
    '',
    '# 任务概览',
    '',
    '<!-- ad:done -->',
    '- Completed `src/api/routes.ts` update.',
    '<!-- /ad:done -->',
    '',
    '<!-- ad:context -->',
    '> [!ad-context]- 滚动上下文快照（点击展开）',
    `> - **任务句柄**：\`ad-dk.9\` · \`task-123\` · 状态 \`${status}\``,
    '> - **执行上下文**：端 `codex` · 工作区 `D:/Example/Repo`',
    '<!-- /ad:context -->',
    '',
    '<!-- ad:lifecycle -->',
    '> [!ad-trace]- Lifecycle',
    '> - Execution started by codex. · 2026-12-15 09:00:00',
    '<!-- /ad:lifecycle -->',
    '',
    '---',
    '',
    '# 进展与执行记录',
    '',
    '<!-- ad:interactions -->',
    '',
    '<!-- ad:volume:1 -->',
  ];
  if (extraHistory) {
    lines.push(
      '',
      '## 2026-12-15 10:00:00',
      '',
      '- Finished initial build',
      '',
      '> [!ad-model] model',
      '> `codex`',
    );
  }
  const text = lines.join('\n') + '\n';
  return crlf ? text.replaceAll('\n', '\r\n') : text;
}

function sampleSubHubCard({ status = 'active', emptyNotes = true } = {}) {
  const marker = emptyNotes ? 'ad-hub-notes-heading ad-hub-notes-empty' : 'ad-hub-notes-heading';
  return [
    '---',
    'cssclasses:',
    '  - ad-project-hub',
    'ad_type: sub_hub',
    'task_id: hub-456',
    'code: ad-dk.16.8',
    'title: 统筹卡',
    'project: AgentDeck',
    `status: "${status}"`,
    'updated_at: 2026-12-15T02:00:00.000Z',
    '---',
    '<!-- ad:hub-header -->',
    '<div class="ad-header"><span class="ad-code">ad-dk.16.8</span> <span class="ad-title">统筹卡</span></div>',
    '<!-- /ad:hub-header -->',
    '',
    '<!-- ad:hub-notes -->',
    `## <span class="${marker}">结论与沉淀</span>`,
    '',
    ...(emptyNotes ? [] : ['- 已有备注']),
    '<!-- /ad:hub-notes -->',
    '',
  ].join('\n');
}

test('statusOptionsForCard covers 6 primary task states, sub_hub, and project_hub in zh and en', () => {
  assert.deepEqual(TASK_STATUSES, ['open', 'in_progress', 'deferred', 'completed', 'closed', 'cancelled']);
  const zhTask = statusOptionsForCard('task', 'zh');
  assert.deepEqual(zhTask.map((o) => o.value), TASK_STATUSES);
  assert.equal(zhTask.find((o) => o.value === 'closed')?.label, '✔ 已结案');
  assert.equal(zhTask.find((o) => o.value === 'closed')?.shortLabel, '已结案');

  const enTask = statusOptionsForCard('task', 'en');
  assert.deepEqual(enTask.map((o) => o.value), TASK_STATUSES);
  assert.equal(enTask.find((o) => o.value === 'closed')?.shortLabel, 'Closed');

  const zhHub = statusOptionsForCard('sub_hub', 'zh');
  assert.deepEqual(zhHub.map((o) => o.value), SUB_HUB_STATUSES);
  assert.equal(zhHub[0].label, '活跃');
  assert.equal(zhHub[1].label, '已归档');

  const enHub = statusOptionsForCard('sub_hub', 'en');
  assert.equal(enHub[0].label, 'Active');
  assert.equal(enHub[1].label, 'Archived');

  assert.deepEqual(statusOptionsForCard('project_hub', 'zh'), []);
});

test('legacy blocked/async status cards normalize to in_progress and clear transient flags on transition', () => {
  const legacyBlocked = sampleTaskCard({ status: 'blocked' }).replace(
    'status: "blocked"',
    'status: "blocked"\nblocked: true\nasync: true\nexternal_state: polling\nneeds_decision: true',
  );
  const cleared = applyCardStatusChange(legacyBlocked, { targetStatus: 'in_progress', lang: 'zh', now: new Date(2026, 11, 16, 18, 0, 0) });
  assert.equal(cleared.changed, true);
  assert.equal(cleared.newStatus, 'in_progress');
  assert.match(cleared.markdown, /^status: "in_progress"/m);
  assert.doesNotMatch(cleared.markdown, /^blocked:/m);
  assert.doesNotMatch(cleared.markdown, /^async:/m);
  assert.doesNotMatch(cleared.markdown, /^external_state:/m);
  assert.doesNotMatch(cleared.markdown, /^needs_decision:/m);
});

test('execution card transitions: completed->closed, reopen, deferred, cancelled, and no-op', () => {
  const now = new Date(2026, 11, 16, 17, 5, 9);

  // completed -> closed (with CRLF + handoff_pending removal)
  const crlfCard = sampleTaskCard({ status: 'completed', handoffPending: true, crlf: true });
  const closedRes = applyCardStatusChange(crlfCard, { targetStatus: 'closed', lang: 'zh', now, reason: '验收通过' });
  assert.equal(closedRes.changed, true);
  assert.equal(closedRes.oldStatus, 'completed');
  assert.equal(closedRes.newStatus, 'closed');
  assert.ok(closedRes.markdown.includes('\r\n'), 'preserves CRLF line endings');
  assert.match(closedRes.markdown, /^status: "closed"/m);
  assert.match(closedRes.markdown, /^review_status: "passed"/m);
  assert.match(closedRes.markdown, /^updated_by: "human"/m);
  assert.doesNotMatch(closedRes.markdown, /^handoff_pending:/m);
  assert.match(closedRes.markdown, /data-status="closed"/);
  assert.match(closedRes.markdown, /<b>状态<\/b> 已结案/);
  assert.match(closedRes.markdown, /<b>更新<\/b> 12-16 17:05/);
  assert.match(closedRes.markdown, /- \*\*任务句柄\*\*：`ad-dk\.9` · `task-123` · 状态 `closed`/);
  assert.match(closedRes.markdown, /> - Lifecycle completed\/pending → closed\/passed \(human: 验收通过\) · 2026-12-16 17:05:09/);
  assert.match(closedRes.markdown, /- 人工状态变更：`completed` → `closed`（待验收 → 已结案）；原因：验收通过/);
  assert.match(closedRes.markdown, /> \[!ad-model\] model\r?\n> `人工`\r?\n\r?\n---\r?\n\r?\n## 2026-12-15 10:00:00/);
  assert.doesNotMatch(closedRes.markdown, /<!-- ad:status -->/);
  assert.doesNotMatch(closedRes.markdown, /<!-- ad:retained -->/);

  // no-op on same status
  const sameRes = applyCardStatusChange(closedRes.markdown, { targetStatus: 'closed', lang: 'zh', now });
  assert.equal(sameRes.changed, false);
  assert.equal(sameRes.markdown, closedRes.markdown);

  // closed -> open (reopen)
  const reopenRes = applyCardStatusChange(closedRes.markdown, { targetStatus: 'open', lang: 'en', now });
  assert.equal(reopenRes.changed, true);
  assert.equal(reopenRes.oldStatus, 'closed');
  assert.equal(reopenRes.newStatus, 'open');
  assert.match(reopenRes.markdown, /^review_status: "pending"/m);
  assert.match(reopenRes.markdown, /- \*\*任务句柄\*\*：`ad-dk\.9` · `task-123` · 状态 `open`/);
  assert.match(reopenRes.markdown, /> - Lifecycle closed\/passed → open\/pending \(human\) · 2026-12-16 17:05:09/);
  assert.match(reopenRes.markdown, /- Manual status change: `closed` → `open` \(Closed → Open\)/);
  assert.match(reopenRes.markdown, /> `Human`/);

  // in_progress -> deferred
  const progCard = sampleTaskCard({ status: 'in_progress' });
  const defRes = applyCardStatusChange(progCard, { targetStatus: 'deferred', lang: 'zh', now });
  assert.equal(defRes.changed, true);
  assert.match(defRes.markdown, /<b>状态<\/b> 暂缓/);

  // open -> cancelled
  const openCard = sampleTaskCard({ status: 'open', handoffPending: true, extraHistory: false });
  const cancelRes = applyCardStatusChange(openCard, { targetStatus: 'cancelled', lang: 'zh', now });
  assert.equal(cancelRes.changed, true);
  assert.doesNotMatch(cancelRes.markdown, /^handoff_pending:/m);
  assert.doesNotMatch(cancelRes.markdown, /<!-- ad:status -->/);
  assert.doesNotMatch(cancelRes.markdown, /<!-- ad:retained -->/);
});

test('sub_hub transitions active <-> archived and rejects project_hub', () => {
  const now = new Date('2026-12-16T09:10:00.000Z');
  const hubCard = sampleSubHubCard({ status: 'active', emptyNotes: true });

  const archived = applyCardStatusChange(hubCard, { targetStatus: 'archived', lang: 'zh', now, reason: '阶段收尾' });
  assert.equal(archived.changed, true);
  assert.equal(archived.adType, 'sub_hub');
  assert.match(archived.markdown, /^status: "archived"/m);
  assert.match(archived.markdown, /^updated_at: 2026-12-16T09:10:00\.000Z/m);
  assert.doesNotMatch(archived.markdown, /ad-hub-notes-empty/);
  assert.match(archived.markdown, /人工状态变更：`active` → `archived`（活跃 → 已归档）；原因：阶段收尾/);

  const reactivated = applyCardStatusChange(archived.markdown, { targetStatus: 'active', lang: 'en', now });
  assert.equal(reactivated.changed, true);
  assert.match(reactivated.markdown, /Manual status change: `archived` → `active` \(Archived → Active\)/);

  const projectHub = '---\nad_type: project_hub\nstatus: active\n---\n# Project\n';
  assert.throws(() => applyCardStatusChange(projectHub, { targetStatus: 'archived' }), /project_hub/);
  assert.throws(() => applyCardStatusChange(hubCard, { targetStatus: 'completed' }), /Invalid status/);
});

test('syncStatusToSqlite updates tasks, completes running runs, delivers web_handoff notices, and dismisses no_card children', (t) => {
  const vault = makeTempVault(t);
  assert.deepEqual(syncStatusToSqlite(vault, { taskId: 'missing', targetStatus: 'closed' }), {
    synced: false,
    rowUpdated: false,
  });

  const stateDir = path.join(vault, '.agentdeck', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const db = new DatabaseSync(path.join(stateDir, 'agentdeck.db'));
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      status TEXT,
      updated_at TEXT,
      updated_by TEXT,
      parent_id TEXT,
      no_card INTEGER,
      dismissed_at TEXT,
      changed_files_json TEXT
    );
    CREATE TABLE task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT,
      status TEXT,
      finished_at TEXT,
      last_activity_at TEXT
    );
    CREATE TABLE notices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT,
      kind TEXT,
      delivered_at TEXT
    );
    CREATE TABLE staged_commands (
      id TEXT PRIMARY KEY,
      task_id TEXT,
      status TEXT,
      result_summary TEXT,
      updated_at TEXT,
      revision INTEGER DEFAULT 0
    );
  `);
  db.prepare("INSERT INTO tasks (id, status, updated_at, parent_id, no_card, changed_files_json) VALUES (?, ?, ?, ?, ?, ?)")
    .run('task-123', 'running', '2026-12-15T00:00:00Z', null, 0, '["src/api/routes.ts"]');
  db.prepare("INSERT INTO tasks (id, status, updated_at, parent_id, no_card) VALUES (?, ?, ?, ?, ?)")
    .run('slice-1', 'running', '2026-12-15T00:00:00Z', 'task-123', 1);
  db.prepare("INSERT INTO task_runs (task_id, status) VALUES (?, ?)").run('task-123', 'running');
  db.prepare("INSERT INTO notices (task_id, kind, delivered_at) VALUES (?, ?, NULL)").run('task-123', 'web_handoff');
  db.prepare("INSERT INTO staged_commands (id, task_id, status, revision) VALUES (?, ?, 'staged', 0)").run('cmd-1', 'task-123');
  db.close();

  const res = syncStatusToSqlite(vault, {
    taskId: 'task-123',
    targetStatus: 'closed',
    updatedAtIso: '2026-12-16T09:15:00.000Z',
    actor: 'human',
  });
  assert.deepEqual(res, { synced: true, rowUpdated: true });

  const reopenSync = syncStatusToSqlite(vault, {
    taskId: 'task-123',
    targetStatus: 'open',
    updatedAtIso: '2026-12-16T09:16:00.000Z',
  });
  assert.deepEqual(reopenSync, { synced: true, rowUpdated: true });

  const verifyDb = new DatabaseSync(path.join(stateDir, 'agentdeck.db'));
  const task = verifyDb.prepare('SELECT status, updated_by FROM tasks WHERE id = ?').get('task-123');
  const slice = verifyDb.prepare('SELECT dismissed_at FROM tasks WHERE id = ?').get('slice-1');
  const run = verifyDb.prepare('SELECT status, finished_at, last_activity_at FROM task_runs WHERE task_id = ?').get('task-123');
  const notice = verifyDb.prepare('SELECT delivered_at FROM notices WHERE task_id = ?').get('task-123');
  const staged = verifyDb.prepare('SELECT status, result_summary, revision FROM staged_commands WHERE id = ?').get('cmd-1');
  verifyDb.close();

  assert.equal(task.status, 'queued');
  assert.equal(task.updated_by, 'human');
  assert.equal(slice.dismissed_at, '2026-12-16T09:15:00.000Z');
  assert.equal(run.status, 'completed');
  assert.equal(run.finished_at, '2026-12-16T09:15:00.000Z');
  assert.equal(run.last_activity_at, '2026-12-16T09:15:00.000Z');
  assert.equal(notice.delivered_at, '2026-12-16T09:15:00.000Z');
  assert.equal(staged.status, 'cancelled');
  assert.equal(staged.revision, 1);
});

test('findStaleContextChunks & transitionCardFile detect stale chunks via covers-files and source-hash on closure', async (t) => {
  const vault = makeTempVault(t);
  const workspace = makeTempVault(t);
  fs.mkdirSync(path.join(workspace, 'src', 'api'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'src', 'ui'), { recursive: true });
  const apiFile = path.join(workspace, 'src', 'api', 'routes.ts');
  const uiFile = path.join(workspace, 'src', 'ui', 'panel.ts');
  fs.writeFileSync(apiFile, 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(uiFile, 'export const ui = 1;\n', 'utf8');

  const uiHash = crypto.createHash('sha256')
    .update('src/ui/panel.ts\0export const ui = 0;\n\0')
    .digest('hex');

  const ctxDir = path.join(workspace, '.agentdeck', 'state', 'context');
  fs.mkdirSync(ctxDir, { recursive: true });
  fs.writeFileSync(path.join(ctxDir, 'MAP.md'), '# MAP\n', 'utf8');
  fs.writeFileSync(path.join(ctxDir, 'api.md'), [
    '---',
    'title: API Endpoints',
    'read-when: Editing routes',
    'covers-files: ["src/api/**/*.ts"]',
    'updated-at: 2026-12-15T00:00:00Z',
    '---',
    '# API',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(ctxDir, 'ui.md'), [
    '---',
    'title: UI Panel',
    'read-when: Editing panel',
    'covers-files: ["src/ui/*.ts"]',
    'updated-at: 2026-12-15T00:00:00Z',
    `source-hash: ${uiHash}`,
    '---',
    '# UI',
  ].join('\n'), 'utf8');

  const relCard = '项目/AgentDeck/ad-dk.9_Test.md';
  const cardAbs = path.join(vault, relCard);
  fs.mkdirSync(path.dirname(cardAbs), { recursive: true });
  const cardText = sampleTaskCard({ status: 'completed' }).replace(/workspace: .*$/m, `workspace: ${workspace.replaceAll('\\', '/')}`);
  fs.writeFileSync(cardAbs, cardText, 'utf8');

  const staleDirect = findStaleContextChunks(vault, { workspace, cardMarkdown: cardText, taskId: 'task-123' });
  assert.deepEqual(staleDirect.map((c) => c.id).sort(), ['api', 'ui']);
  assert.equal(staleDirect.find((c) => c.id === 'api')?.reason, 'changed_files');
  assert.deepEqual(staleDirect.find((c) => c.id === 'api')?.matchedFiles, ['src/api/routes.ts']);
  assert.equal(staleDirect.find((c) => c.id === 'ui')?.reason, 'source_hash');

  const result = await transitionCardFile({
    vaultRoot: vault,
    relativePath: relCard,
    targetStatus: 'closed',
    lang: 'zh',
  });
  assert.equal(result.changed, true);
  assert.equal(result.staleChunks.length, 2);
  assert.match(fs.readFileSync(cardAbs, 'utf8'), /^status: "closed"/m);
});

test('createSelfWriteGuard tracks in-flight writes and suppression window', async () => {
  const guard = createSelfWriteGuard(60);
  const rel = '项目\\AgentDeck\\card.md';
  assert.equal(guard.isInFlight(rel), false);
  assert.equal(guard.isSuppressed(rel), false);

  guard.begin(rel);
  assert.equal(guard.isInFlight('项目/AgentDeck/card.md'), true);
  assert.equal(guard.isSuppressed('项目/AgentDeck/card.md'), true);

  guard.end(rel);
  assert.equal(guard.isInFlight(rel), false);
  assert.equal(guard.isSuppressed(rel), true);

  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(guard.isSuppressed(rel), false);
});
