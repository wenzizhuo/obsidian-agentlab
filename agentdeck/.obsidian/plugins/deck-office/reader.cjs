'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { lifecycle } = require('../../../.agentdeck/lifecycle.cjs');
const { cardKinds } = require('../../../.agentdeck/status-contract.json');
const os = require('node:os');
const { StringDecoder } = require('node:string_decoder');
const { buildWorkbench } = require('./workbench.cjs');
const telemetryShared = require(path.join(__dirname, '..', '..', '..', '.agentdeck', 'telemetry-shared.cjs'));

const { readRange, readSnapshot, stat, stamp } = require('./sqlite-image.cjs');
const TAIL = 64 * 1024;
const RECENT = 6 * 3600 * 1000;
const TELEMETRY_HISTORY = 30 * 24 * 3600 * 1000;
const GEMINI_ACTIVE_MS = 120 * 1000;
// Both vault layouts are scanned so a vault can be renamed between zh and en
// without losing existing cards and run manifests.
const AREAS = ['项目', 'Other Tasks', 'Projects', 'Inbox', '其他任务'];
const SUMMARY_NAMES = new Set(['断点摘要.md', 'Summary.md']);
const TRANSCRIPT_NAMES = new Set(['交互记录.md', 'Transcript.md']);
const ROSTER = [
  ['gemini', 'gemini'], ['codex', 'codex'], ['claude', 'claude'], ['dsh', 'dsh']
];
// UI labels are selected from the vault language. `MODE` stays the zh table so
// older callers and tests keep their existing contract.
const LABELS = {
  zh: {
    work: '工作中',
    reviewing: '复审中',
    queued: '准备中',
    review: '待复核',
    needs: '需处理',
    paused: '已暂停',
    idle: '休息中',
    tired: '休息中',
    unknown: '状态待更新',
    coaching: '指导中',
    joint: '协同中',
    needsHelp: '需协助',
    quotaOut: '额度用尽',
    running: '已运行 ',
    tool: '工具 ',
    callTool: '调用工具',
    command: '执行命令',
    fileChange: '改文件',
    reply: '回复',
    reasoning: '推理',
    roundDone: '完成一轮',
    roundFailed: '本轮失败'
  },
  en: {
    work: 'Working',
    reviewing: 'Reviewing',
    queued: 'Preparing',
    review: 'In review',
    needs: 'Needs attention',
    paused: 'Paused',
    idle: 'Resting',
    tired: 'Resting',
    unknown: 'Status pending',
    coaching: 'Coaching',
    joint: 'Collaborating',
    needsHelp: 'Needs help',
    quotaOut: 'Quota exhausted',
    running: 'Running ',
    tool: 'Tool ',
    callTool: 'Calling tool',
    command: 'Running command',
    fileChange: 'Editing files',
    reply: 'Replying',
    reasoning: 'Thinking',
    roundDone: 'Round complete',
    roundFailed: 'Round failed'
  }
};
const labelsFor = lang => LABELS[lang] || LABELS.zh;
const MODE = LABELS.zh;
const ACTIVE = new Set(['running']);
const DEFAULT_INTERACTIVE_INACTIVITY_MS = 15 * 60 * 1000;
const TASK_PRIORITY = ['running', 'coaching', 'needs', 'joint', 'review', 'paused', 'in_progress', 'awaiting', 'queued'];
// A web-dispatched task finished inside this window gets the compact "直派完成" highlight.
const WEB_DIRECT_HIGHLIGHT_MS = 10 * 60 * 1000;
const REMOTE_LIGHT_STALE_MS = 10 * 60 * 1000;
const statusCanBeBusy = task => lifecycle({ status: task.checkpoint || task.state, reviewStatus: task.review }).status === 'in_progress';

function executionInactivityMs(root, options = {}) {
  if (Number.isFinite(Number(options.executionInactivityMs)) && Number(options.executionInactivityMs) > 0) {
    return Math.max(3000, Number(options.executionInactivityMs));
  }
  const envMs = Number(process.env.AGENTDECK_INTERACTIVE_INACTIVITY_MS);
  if (Number.isFinite(envMs) && envMs > 0) return Math.max(3000, Math.min(envMs, 24 * 60 * 60 * 1000));
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(root, '.agentdeck/state/deck.config.json'), 'utf8').replace(/^\uFEFF/, '')
    );
    const execution = config?.execution && typeof config.execution === 'object' ? config.execution : config;
    const minutes = Number(execution?.interactiveInactivityMinutes);
    if (Number.isFinite(minutes) && minutes > 0) return Math.max(3000, Math.min(minutes, 24 * 60) * 60 * 1000);
  } catch { /* documented 15-minute default */ }
  return DEFAULT_INTERACTIVE_INACTIVITY_MS;
}

function runIsFresh(run, nowMs, inactivityMs) {
  if (String(run?.status || '').toLowerCase() !== 'running') return false;
  const kind = String(run.execution_kind || 'unknown').toLowerCase();
  if (kind === 'dispatch') return true;
  if (kind !== 'interactive' && kind !== 'review' && kind !== 'unknown') return false;
  const activity = timestamp(run.last_activity_at || run.started_at);
  if (!activity) return false;
  const age = nowMs - activity;
  return age >= -300000 && age <= inactivityMs;
}
const taskPriority = task => TASK_PRIORITY.indexOf(task.status);
const NON_OFFICE_STATES = new Set(['closed', 'deferred', 'cancelled', 'async', 'open', 'queued']);
const attached = task => task.mode !== 'review' && task.state !== 'async' && task.checkpoint !== 'async' &&
  !(task.mode !== 'needs' && task.review !== 'failed' &&
    (task.checkpoint === 'completed' || task.state === 'completed') && !task.executionActive);
const isCurrent = task => attached(task) && !task.dismissed && !NON_OFFICE_STATES.has(task.checkpoint) &&
  !NON_OFFICE_STATES.has(task.state) &&
  lifecycle({ status: task.checkpoint || task.state, reviewStatus: task.review }).group !== 'history';
const ISSUES = new Set([
  'blocked',
  'failed',
  'launch_failed',
  'timed_out',
  'interrupted',
  'orphaned',
  'needs_reassignment',
  'needs_recovery'
]);
const slash = (value) => value.split(path.sep).join('/');
const timestamp = (value) =>
  Date.parse(String(value || '').replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2+08:00')) || 0;

// Language: explicit env override, then vault config, then vault layout.
// Absent signals default to zh so existing zh vaults and tests are unchanged.
function detectLang(root) {
  const fromEnv = String(process.env.AGENTDECK_LANG || '').trim().toLowerCase();
  if (fromEnv === 'en' || fromEnv === 'zh') return fromEnv;
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(root, '.agentdeck/state/deck.config.json'), 'utf8').replace(/^\uFEFF/, '')
    );
    const lang = String(config?.lang || '').trim().toLowerCase();
    if (lang === 'en' || lang === 'zh') return lang;
  } catch {
    /* config is optional */
  }
  const has = (relative) => {
    try { return fs.existsSync(path.join(root, relative)); } catch { return false; }
  };
  if (has('Dashboard.md') || has('Projects') || has('Inbox')) return 'en';
  if (has('工作台.md') || has('项目') || has('Other Tasks') || has('其他任务')) return 'zh';
  return 'zh';
}

// Card numbering: `.agentdeck/state/card-policy.json` `numbering` decides the
// active code prefix and which legacy prefixes stay readable. Both default to
// the shipped ad/ah pair so an untouched vault keeps working.
const DEFAULT_NUMBERING = { prefix: 'ad', acceptedPrefixes: ['ah'] };
const PREFIX_RE = /^[a-z][a-z\d]*$/i;
const CODE_BODY = '[a-z\\d]+(?:\\.(?:[1-9]\\d*|[a-z\\d]+)(?:\\.(?:0|[1-9]\\d*))*)?';
function readNumbering(root) {
  const fallback = { prefix: DEFAULT_NUMBERING.prefix, acceptedPrefixes: DEFAULT_NUMBERING.acceptedPrefixes.slice() };
  let raw;
  try {
    const policy = JSON.parse(
      fs.readFileSync(path.join(root, '.agentdeck/state/card-policy.json'), 'utf8').replace(/^\uFEFF/, '')
    );
    raw = policy?.numbering;
  } catch { return fallback; }
  if (!raw || typeof raw !== 'object') return fallback;
  const prefix = typeof raw.prefix === 'string' ? raw.prefix.trim().toLowerCase() : '';
  const accepted = Array.isArray(raw.acceptedPrefixes)
    ? raw.acceptedPrefixes
        .map((value) => (typeof value === 'string' ? value.trim().toLowerCase() : ''))
        .filter((value) => PREFIX_RE.test(value))
    : null;
  return {
    prefix: PREFIX_RE.test(prefix) ? prefix : fallback.prefix,
    acceptedPrefixes: accepted === null ? fallback.acceptedPrefixes : accepted
  };
}
function codePrefixPattern(numbering) {
  const list = [numbering?.prefix, ...(numbering?.acceptedPrefixes || [])]
    .map((value) => (typeof value === 'string' ? value.trim().toLowerCase() : ''))
    .filter((value) => PREFIX_RE.test(value));
  const unique = [...new Set(list.length ? list : [DEFAULT_NUMBERING.prefix, ...DEFAULT_NUMBERING.acceptedPrefixes])];
  return '(?:' + unique.join('|') + ')';
}
const codePattern = (numbering) => new RegExp('^' + codePrefixPattern(numbering) + '-' + CODE_BODY + '$', 'i');
const codeFilePattern = (numbering) =>
  new RegExp('^(' + codePrefixPattern(numbering) + '-' + CODE_BODY + ')_', 'i');
const codePathPattern = (numbering) =>
  new RegExp('(?:^|[\\\\/])(' + codePrefixPattern(numbering) + '-' + CODE_BODY + ')_', 'i');

function readTaskRows(file, previous) {
  return readSnapshot(file, previous, (db) => {
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((c) => c.name)
    );
    if (!['id', 'agent', 'status'].every((c) => columns.has(c))) throw Error('任务表不可用');
    const names = [
      'id',
      'agent',
      'status',
      'title',
      'caller_agent',
      'parent_id',
      'project_name',
      'started_at',
      'conversation_closed_at',
      'created_at',
      'updated_at',
      'finished_at',
      'mirror_path',
      'task_file',
      'log_path',
      'model',
      'model_override',
      'observed_model',
      'changed_files_json',
      'dismissed_at',
      'worker_pid',
      'no_card',
      'reassignments',
      'rework_of',
      'scope_json',
    ];
    const fields = names.map((c) => (columns.has(c) ? c : 'NULL AS ' + c));
    if (columns.has('prompt')) fields.push('substr(prompt,1,160) AS prompt');
    return db.prepare('SELECT ' + fields.join(',') + ' FROM tasks').all();
  });
}

function readTaskExtras(file, previous, nowMs) {
  return readSnapshot(file, previous, (db) => {
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
    );
    let runs = [];
    if (tables.has('task_runs')) {
      const runCols = new Set(db.prepare('PRAGMA table_info(task_runs)').all().map((c) => c.name));
      const resumedSel = runCols.has('resumed') ? 'resumed' : '0 AS resumed';
      const kindSel = runCols.has('execution_kind') ? 'execution_kind' : 'NULL AS execution_kind';
      const sessionSel = runCols.has('session_id') ? 'session_id' : 'NULL AS session_id';
      const activitySel = runCols.has('last_activity_at') ? 'last_activity_at' : 'NULL AS last_activity_at';
      runs = db.prepare(`SELECT id, task_id, agent, model, effort, ${resumedSel}, status, started_at, finished_at, usage_json, ${kindSel}, ${sessionSel}, ${activitySel} FROM task_runs WHERE status = 'running' OR julianday(started_at) >= julianday(?) ORDER BY id DESC`)
        .all(new Date(nowMs - TELEMETRY_HISTORY).toISOString());
    }
    const reviews = tables.has('task_reviews')
      ? db.prepare('SELECT task_id, delivery_round, status FROM task_reviews').all()
      : [];
    const notices = tables.has('notices')
      ? db.prepare("SELECT id, task_id, kind, message, created_at FROM notices WHERE kind = 'web_handoff' AND delivered_at IS NULL ORDER BY id DESC").all()
      : [];
    const staged = tables.has('staged_commands')
      ? db.prepare("SELECT sc.id, sc.task_id, sc.command, sc.cwd, sc.purpose, sc.created_at FROM staged_commands sc WHERE sc.status = 'staged' AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = sc.task_id AND t.status IN ('closed','cancelled','archived')) ORDER BY sc.id DESC").all()
      : [];
    const stagedByTask = tables.has('staged_commands')
      ? db.prepare("SELECT sc.task_id AS taskId, COUNT(*) AS count FROM staged_commands sc WHERE sc.status = 'staged' AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = sc.task_id AND t.status IN ('closed','cancelled','archived')) GROUP BY sc.task_id").all()
      : null;
    const stagedCount = stagedByTask?.reduce((total, entry) => total + entry.count, 0) || 0;
    return { runs, reviews, notices, staged, stagedByTask, stagedCount };
  });
}

// Vault areas are bilingual: a project card lives under `项目/<name>/` in a zh
// vault and `Projects/<name>/` in an en vault. Inbox cards stay area-level.
function inboxLabel(lang, root) {
  if (lang === 'en') return 'Inbox';
  const alternate = root && fs.statSync(path.join(root, 'Other Tasks'), { throwIfNoEntry: false })?.isDirectory();
  return alternate ? 'Other Tasks' : '其他任务';
}

function buildTelemetryPayload(sqlExtras, sqlRowsMap, rawRuns, nowMs, lang = 'zh', numbering = DEFAULT_NUMBERING, inboxProject = inboxLabel(lang)) {
  const cutoff = nowMs - TELEMETRY_HISTORY;
  const reviewMap = new Map();
  for (const r of sqlExtras?.reviews || []) {
    const prev = reviewMap.get(r.task_id);
    if (!prev || (r.delivery_round || 0) >= (prev.delivery_round || 0)) {
      reviewMap.set(r.task_id, r);
    }
  }
  const seen = new Set();
  const sqlRunKeys = new Set();
  const samples = [];
  const toDay = (ms) => {
    const d = new Date(ms + 8 * 3600 * 1000);
    return d.toISOString().slice(0, 10);
  };
  const cleanProject = (raw) => {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (!s || ['null', 'none', 'undefined', '~'].includes(s.toLowerCase())) return '';
    return s;
  };
  // Shared run identity so a SQL row and its Python manifest count once.
  const runIdentity = (taskId, agent, ms) => `${taskId || ''}\0${agent || ''}\0${ms}`;
  const projectFromPath = (raw) => {
    const s = typeof raw === 'string' ? raw.replace(/\\/g, '/') : '';
    if (!s) return '';
    const named = /(?:^|\/)(?:项目|Projects)\/([^/]+)\//.exec(s);
    if (named) return cleanProject(named[1]);
    const inbox = /(?:^|\/)(?:Other Tasks|Inbox|其他任务)\//.exec(s);
    if (inbox) return inboxProject;
    return '';
  };
  const normalizeModelEffort = (agent, model, effort) => {
    const identity = telemetryShared.normalizeTelemetryIdentity(agent, model, effort);
    const name = identity.model.normalize('NFKC');
    const modelKey = name.toLowerCase().replace(/[\s_‐‑–—-]+/g, '-');
    return { ...identity, model: name, modelKey };
  };
  const extractCacheMetrics = (usageInput) => {
    let u = usageInput;
    if (typeof u === 'string' && u.trim()) {
      try { u = JSON.parse(u); } catch { u = null; }
    }
    if (!u || typeof u !== 'object') return { inputTokens: null, cachedTokens: null, outputTokens: null };
    const output = u.outputTokens ?? u.output_tokens;
    const outputTokens = output != null && Number.isFinite(Number(output)) && Number(output) >= 0
      ? Number(output) : null;
    const freshExplicit = Number(u.freshInputTokens ?? u.fresh_input_tokens);
    const inp = Number(u.inputTokens ?? u.input_tokens);
    const cacheValue = u.cachedInputTokens ?? u.cached_input_tokens ?? u.cacheReadTokens ?? u.cache_read_tokens ?? u.cache_read_input_tokens;
    const cachedRaw = cacheValue == null || cacheValue === '' ? NaN : Number(cacheValue);
    const cached = Number.isFinite(cachedRaw) && cachedRaw >= 0 ? cachedRaw : 0;
    const hasIndependentCache = u.cache_read_input_tokens !== undefined || u.cache_read_tokens !== undefined;
    let totalInput = null;
    if (Number.isFinite(freshExplicit) && freshExplicit >= 0) {
      totalInput = freshExplicit + cached;
    } else if (Number.isFinite(inp) && inp > 0) {
      totalInput = (hasIndependentCache || cached > inp) ? (inp + cached) : inp;
    } else if (cached > 0) {
      totalInput = cached;
    }
    if (!Number.isFinite(totalInput) || totalInput <= 0) return { inputTokens: null, cachedTokens: null, outputTokens };
    return {
      inputTokens: totalInput,
      cachedTokens: Number.isFinite(cachedRaw) && cachedRaw >= 0 ? Math.min(totalInput, cached) : null,
      outputTokens,
    };
  };
  const parentTaskIds = new Set();
  const taskHasWorkerRuns = new Set();
  for (const t of sqlRowsMap.values()) {
    if (t?.parent_id) parentTaskIds.add(t.parent_id);
  }
  for (const r of sqlExtras?.runs || []) {
    const ag = String(r.agent || '').trim().toLowerCase();
    if (ag && ag !== 'antigravity' && r.task_id) taskHasWorkerRuns.add(r.task_id);
  }
  for (const r of rawRuns || []) {
    const ag = String(r.agent || '').trim().toLowerCase();
    if (ag && ag !== 'antigravity' && r.task_id) taskHasWorkerRuns.add(r.task_id);
  }

  for (const r of sqlExtras?.runs || []) {
    if (r.status === 'running') continue;
    const ms = Date.parse(r.started_at || '');
    if (!Number.isFinite(ms) || ms < cutoff) continue;
    const key = `sql:${r.id}`;
    seen.add(key);
    const task = sqlRowsMap.get(r.task_id);
    const dur = r.finished_at && Number.isFinite(Date.parse(r.finished_at))
      ? Math.max(0, (Date.parse(r.finished_at) - ms) / 1000)
      : null;
    const cache = extractCacheMetrics(r.usage_json);
    const id = normalizeModelEffort(r.agent, r.model || task?.observed_model || task?.model_override, r.effort);
    const ok = r.status === 'completed';
    const cancelled = r.status === 'cancelled';
    const isOrchestrator = (r.task_id && parentTaskIds.has(r.task_id)) ||
      (id.agent === 'antigravity' && Boolean(r.task_id && taskHasWorkerRuns.has(r.task_id)));
    sqlRunKeys.add(runIdentity(r.task_id, id.agent, ms));
    samples.push({
      _key: key,
      _taskId: r.task_id || null,
      _ms: ms,
      _reassignments: Number(task?.reassignments || 0),
      _isOrchestrator: isOrchestrator,
      _cancelled: cancelled,
      day: toDay(ms),
      project: cleanProject(task?.project_name) || projectFromPath(task?.mirror_path) || inboxProject,
      agent: id.agent,
      model: id.model,
      modelKey: id.modelKey,
      effort: id.effort,
      ok,
      firstPass: !ok ? false : null,
      firstPassScore: null,
      durationSec: dur,
      inputTokens: cache.inputTokens,
      cachedTokens: cache.cachedTokens,
      outputTokens: cache.outputTokens,
    });
  }
  for (const r of rawRuns || []) {
    const state = String(r.state || '').trim().toLowerCase();
    if (state === 'starting' || state === 'running') continue;
    const ms = Date.parse(r.started_at || '');
    if (!Number.isFinite(ms) || ms < cutoff) continue;
    const cache = extractCacheMetrics(r.usage || r.usage_json);
    const id = normalizeModelEffort(r.agent, r.model, r.effort);
    const taskId = typeof r.task_id === 'string' ? r.task_id.trim() : null;
    // A Python manifest that mirrors a SQL task_runs row (same task, agent and
    // start time) is the same physical run; skip it instead of double counting.
    if (sqlRunKeys.has(runIdentity(taskId, id.agent, ms))) continue;
    const key = `raw:${r.run_id || r.id || ms}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cancelled = state === 'cancelled' || state === 'interrupted';
    const ok = (!state || state === 'completed') && (r.exit_code === undefined || r.exit_code === 0);
    const isOrchestrator = (taskId && parentTaskIds.has(taskId)) ||
      (id.agent === 'antigravity' && Boolean(taskId && taskHasWorkerRuns.has(taskId)));
    samples.push({
      _key: key,
      _taskId: taskId,
      _ms: ms,
      _reassignments: 0,
      _isOrchestrator: isOrchestrator,
      _cancelled: cancelled,
      day: toDay(ms),
      project: cleanProject(r.project_name) || cleanProject(r.project) || projectFromPath(r.transcript) || inboxProject,
      agent: id.agent,
      model: id.model,
      modelKey: id.modelKey,
      effort: id.effort,
      ok,
      firstPass: !ok ? false : (typeof r.first_pass === 'boolean' ? r.first_pass : null),
      firstPassScore: null,
      durationSec: typeof r.duration_sec === 'number' ? r.duration_sec : null,
      inputTokens: cache.inputTokens,
      cachedTokens: cache.cachedTokens,
      outputTokens: cache.outputTokens,
    });
  }

  // Shared leaf grouping (same module as the CLI telemetry.ts): full rework_of chain with
  // short-code resolution (full dotted card code parsed from mirror_path) + no_card heuristics.
  const codeToTaskId = new Map();
  const codeFromMirror = codePathPattern(numbering);
  for (const t of sqlRowsMap.values()) {
    const m = codeFromMirror.exec(String(t?.mirror_path || ''));
    if (m && t.id) codeToTaskId.set(m[1].toLowerCase(), t.id);
  }
  const reviewStatusById = new Map();
  for (const [id, r] of reviewMap) reviewStatusById.set(id, r.status);
  const reworkGroups = telemetryShared.buildReworkGroups({
    tasks: [...sqlRowsMap.values()],
    parentTaskIds,
    reviews: reviewStatusById,
    codeToTaskId
  });
  const uf = { has: (id) => reworkGroups.has(id) };
  const ufFind = (id) => reworkGroups.find(id);

  const leafUnits = new Map();
  for (const s of samples) {
    if (s._isOrchestrator) continue;
    const lk = (s._taskId && uf.has(s._taskId))
      ? `b:${ufFind(s._taskId)}`
      : (s._taskId ? `t:${s._taskId}` : `r:${s._key}`);
    const list = leafUnits.get(lk) || [];
    list.push(s);
    leafUnits.set(lk, list);
  }

  const resolveAncestorOutcome = (taskId) => telemetryShared.resolveAncestorOutcome(taskId, {
    getParentId: (id) => sqlRowsMap.get(id)?.parent_id || undefined,
    getStatus: (id) => sqlRowsMap.get(id)?.status,
    getReview: (id) => reviewMap.get(id)?.status
  });

  for (const list of leafUnits.values()) {
    list.sort((a, b) => a._ms - b._ms || a._key.localeCompare(b._key));
    const latest = list[list.length - 1];
    const maxReassign = list.reduce((acc, x) => Math.max(acc, x._reassignments || 0), 0);
    const n = Math.max(list.length, 1 + maxReassign);
    const task = latest._taskId ? sqlRowsMap.get(latest._taskId) : null;
    const rev = latest._taskId ? reviewMap.get(latest._taskId)?.status : null;
    let score = null;
    if (latest._cancelled || task?.status === 'cancelled' || rev === 'failed' || !latest.ok) {
      score = 0;
    } else if (rev === 'passed' || task?.status === 'closed') {
      score = 1 / n;
    } else if (latest._taskId) {
      const anc = resolveAncestorOutcome(latest._taskId);
      if (anc === 'passed') score = 1 / n;
      else if (anc === 'failed' || anc === 'cancelled') score = 0;
    }
    if (score !== null) {
      latest.firstPassScore = score;
      latest.firstPass = score >= 1;
    }
  }

  for (const s of samples) {
    s.firstPassNumerator = s.firstPassScore ?? (s.firstPass === null ? 0 : Number(s.firstPass));
    s.firstPassDenominator = Number(s.firstPassScore !== null || s.firstPass !== null);
    delete s._key;
    delete s._taskId;
    delete s._ms;
    delete s._reassignments;
    delete s._isOrchestrator;
    delete s._cancelled;
  }
  return { runs: samples };
}

function buildPendingAlerts(sqlExtras, sqlRowsMap, lang = 'zh', coordinatorRefs = new Set()) {
  const text = lang === 'en'
    ? { handoff: 'New web handoff request', staged: 'Staged command waiting to run', takeover: 'Taking over' }
    : { handoff: '收到新的 Web 交接指令', staged: '待执行暂存命令', takeover: '接手执行' };
  const handoffs = [];
  for (const n of sqlExtras?.notices || []) {
    let payload = {};
    try { payload = JSON.parse(n.message || '{}'); } catch {}
    const ref = payload.cardCode || payload.taskId || n.task_id || '';
    if ([payload.cardCode, payload.taskId, n.task_id].some(id => coordinatorRefs.has(id))) continue;
    handoffs.push({
      id: `notice:${n.id}`,
      code: payload.cardCode || '',
      taskId: payload.taskId || n.task_id || '',
      summary: String(payload.summary || text.handoff).slice(0, 120),
      copyCmd: ref
        ? `python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir ${ref} --status in_progress --log "${text.takeover}"`
        : '',
    });
  }
  const stagedCommands = [];
  for (const c of sqlExtras?.staged || []) {
    if (coordinatorRefs.has(c.task_id)) continue;
    if (stagedCommands.length === 20) break;
    const task = sqlRowsMap.get(c.task_id);
    stagedCommands.push({
      id: `cmd:${c.id}`,
      taskId: c.task_id,
      title: task?.title || c.task_id,
      purpose: String(c.purpose || text.staged),
      command: String(c.command || ''),
      notify: ['open', 'blocked'].includes(task?.status),
    });
  }
  return { handoffs, stagedCommands };
}

function within(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function existing(root, candidate) {
  if (!candidate) return null;
  const full = path.resolve(root, candidate);
  try {
    return within(root, full) && fs.statSync(full, { throwIfNoEntry: false })?.isFile() && within(root, fs.realpathSync.native(full))
      ? full
      : null;
  } catch {
    return null;
  }
}
function filesBelow(dir, depth, accept, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && depth) filesBelow(file, depth - 1, accept, out);
    else if (entry.isFile() && accept(entry.name)) out.push(file);
  }
  return out;
}
function frontmatter(text) {
  const head = text.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const data = {};
  if (!head) return data;
  for (const line of head[1].split(/\r?\n/)) {
    const pair = line.match(/^([a-z_]+):[ \t]*(.*)$/);
    if (!pair) continue;
    let value = pair[2].trim();
    if (value.startsWith('"')) {
      try {
        value = JSON.parse(value);
      } catch {
        value = value.slice(1, -1);
      }
    } else if (value.startsWith("'")) value = value.slice(1, -1).replace(/''/g, "'");
    data[pair[1]] = value === 'null' ? '' : value;
  }
  return data;
}
// Accepts a frontmatter `code:`, the card file name or a run/mirror path stem.
// Any configured prefix (active + accepted legacy) and full dotted codes parse here.
function taskCode(value, file, numbering = DEFAULT_NUMBERING) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (clean && codePattern(numbering).test(clean)) return clean;
  return codeFilePattern(numbering).exec(path.basename(file || ''))?.[1];
}
function anchorFromText(text, lang) {
  return /^#{1,2}[ \t]+Progress and Execution History[ \t]*$/m.test(text) ? '#Progress and Execution History' :
    /^#{1,2}[ \t]+进展与执行记录[ \t]*$/m.test(text) ? '#进展与执行记录' :
    /^#{1,2}[ \t]+Progress & Interactions[ \t]*$/m.test(text) ? '#Progress & Interactions' :
    /^#{1,2}[ \t]+交互记录[ \t]*$/m.test(text) ? '#交互记录' :
        (lang === 'en' ? '#Progress & Interactions' : '#交互记录');
}
function interactionAnchor(root, relative, cache, lang = 'zh', notes) {
  // Current cards use i18n.json `progress`: "# Progress and Execution History" /
  // "# 进展与执行记录"; older cards keep "# Progress & Interactions" / "# 交互记录"
  // as a fallback match. A summary card itself opens at the top.
  if (!relative || SUMMARY_NAMES.has(path.basename(relative))) return null;
  const cached = notes?.get(path.resolve(root, relative));
  if (cached?.anchor) return cached.anchor;
  const file = existing(root, relative);
  if (file) {
    try {
      const info = stat(file), signature = stamp(info);
      const previous = cache.get(file);
      if (previous?.signature === signature) return previous.anchor;
      const size = Math.min(Number(info.size || 0), 2 * 1024 * 1024);
      const text = readRange(file, 0, size).toString('utf8');
      const anchor = anchorFromText(text, lang);
      cache.set(file, { signature, anchor });
      return anchor;
    } catch { /* Fall back to the legacy anchor. */ }
  }
  return lang === 'en' ? '#Progress & Interactions' : '#交互记录';
}
function displayMode(task, now) {
  const card = lifecycle({ status: task.checkpoint || task.state, reviewStatus: task.review });
  if (task.dismissed || card.group === 'history' || card.status === 'async') return null;
  if (card.group === 'deferred') return task.state === 'paused' ? 'paused' : null;
  // Reliable live execution (including a dispatched worker) is evidence even if
  // the card status says review/blocked. Interactive residual runs are filtered
  // out before this point for non-busy cards.
  if (task.executionActive) return 'work';
  if (task.checkpoint && card.reason === 'acceptance' && !task.noCard) return 'review';
  if (task.checkpoint && card.group === 'attention') return 'needs';
  if (ACTIVE.has(task.state)) return null;
  if (task.state === 'paused') return 'paused';
  if (task.checkpoint === 'blocked' || task.review === 'failed') return 'needs';
  if (['deferred', 'cancelled'].includes(task.checkpoint) || task.state === 'cancelled') return null;
  if (ISSUES.has(task.state))
    return task.source === 'python' || now - timestamp(task.updated) < RECENT ? 'needs' : null;
  // A no_card slice reports to its parent controller. Completed changed files are
  // delivery evidence for that parent, not a standalone human review request.
  const sliceDelivered = task.noCard && task.state === 'completed' && !task.mirror && task.review !== 'pending';
  if (
    !sliceDelivered &&
    task.state === 'completed' &&
    task.review !== 'passed' &&
    (task.review === 'pending' || (task.changed && now - timestamp(task.updated) < RECENT))
  )
    return 'review';
  // Ownership, in_progress status and unexpired leases are workflow state, not activity.
  return task.executionActive ? 'work' : null;
}
function agentKey(name) {
  const key = String(name || '').trim().toLowerCase();
  if (['antigravity', 'antigravity-cli', 'agy', 'gemini'].includes(key)) return 'gemini';
  if (['claude', 'claude?', 'claude code', 'claude code · deepseek'].includes(key)) return 'claude';
  if (['dsh', 'deepseek', 'deepseek-direct'].includes(key)) return 'dsh';
  return key;
}

function modelId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return /^[a-z0-9][a-z0-9._-]*$/i.test(id) && id.toLowerCase() !== 'default' ? id : '';
}

function logJson(text) {
  try { return JSON.parse(text.trim()); }
  catch { return null; }
}

const ACTION_TAIL = 12 * 1024;
// Compact "last action" labels for the live pulse. Unknown event shapes stay silent.
function logActionLabel(line, lang = 'zh') {
  const labels = labelsFor(lang);
  const event = logJson(line);
  if (!event || typeof event !== 'object') return '';
  const item = event.item && typeof event.item === 'object' ? event.item : event;
  const tool = typeof item.tool === 'string' ? item.tool.trim() : '';
  if (item.type === 'mcp_tool_call') return tool ? labels.tool + tool : labels.callTool;
  if (item.type === 'command_execution' || item.type === 'shell_command') return labels.command;
  if (item.type === 'file_change' || item.type === 'patch_apply') return labels.fileChange;
  if (item.type === 'agent_message') return labels.reply;
  if (item.type === 'reasoning') return labels.reasoning;
  if (event.type === 'turn.completed') return labels.roundDone;
  if (event.type === 'turn.failed') return labels.roundFailed;
  const command = event?.result?.command?.name || event?.command?.name;
  if (typeof command === 'string' && command) return 'agy ' + command;
  return '';
}

function antigravityEventModel(event) {
  const result = event?.result || event;
  return modelId(result?.model) || modelId(result?.model_id) || modelId(result?.model_name) ||
    modelId(event?.message?.model) ||
    (result?.command?.name === 'model' ? modelId(result.command.data?.id) : '');
}

function antigravityLogModel(text, since) {
  const start = Math.max(text.lastIndexOf('\nDeck Core run: '), text.lastIndexOf('\nShareLane run: '));
  const segment = text.slice(start < 0 ? 0 : start + 1);
  const header = /^(?:Deck Core|ShareLane) run: ([^\r\n]+)\r?\nModel: ([^\r\n]*)\r?\nStarted: ([^\r\n]+)/.exec(segment);
  if (header && (agentKey(header[1]) !== 'gemini' ||
      (since && timestamp(header[3]) < timestamp(since)))) return '';
  const body = segment.replace(/^\[stdout\] /gm, '');
  const whole = antigravityEventModel(logJson(body));
  if (whole) return whole;
  for (const line of body.split('\n').reverse()) {
    const model = antigravityEventModel(logJson(line));
    if (model) return model;
  }
  return modelId(header?.[2].split(' · ')[0]);
}

const roleIds = new Set(ROSTER.map(([id]) => id));
function knownRole(value) {
  const key = agentKey(value);
  return roleIds.has(key) ? key : '';
}

function elapsedLabel(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return hours + 'h' + String(minutes).padStart(2, '0') + 'm';
  if (minutes) return minutes + 'm' + String(seconds).padStart(2, '0') + 's';
  return seconds + 's';
}

function coordination(current) {
  const meetings = new Map();
  const involvement = new Map();
  const formal = new Set();
  const assign = (kind, id, members) => {
    for (const [role, task] of members)
      if (!meetings.has(role)) meetings.set(role, { kind, id, task });
  };
  const participant = (task, owner) =>
    [...new Set([knownRole(task.agent), knownRole(owner)].filter(Boolean))].map(role => [role, task]);
  const record = (kind, members) => {
    for (const [agent, task] of members) {
      if (!involvement.has(agent)) involvement.set(agent, new Map());
      involvement.get(agent).set(task.id, kind);
    }
  };
  for (const t of current) {
    const blocked = !t.runs.length && (t.checkpoint === 'blocked' || ['blocked', 'needs_reassignment'].includes(t.state));
    const help = t.coordinationState === 'needs_help';
    if (blocked || help || t.mode === 'needs') {
      const members = participant(t, t.reviewer || t.sender);
      if (help) {
        for (const run of t.runs) {
          if (knownRole(run.agent) && !members.some(([agent]) => agent === run.agent))
            members.push([run.agent, t]);
        }
      }
      record('needs', members);
      if (!blocked && !help) continue;
      formal.add(t.id);
      assign('needs', t.id, members);
    }
  }

  const active = current.filter(t => t.runs.length && !formal.has(t.id) &&
    (t.coordinationState === 'active' || t.runs.some(r => r.state === 'running')));
  const groups = [];
  for (const task of active) {
    const connected = groups.filter(group => group.some(other =>
      Boolean(task.task_id && task.task_id === other.parentId) ||
      Boolean(other.task_id && other.task_id === task.parentId) ||
      Boolean(task.project && task.project === other.project &&
        task.collaborationId && task.collaborationId === other.collaborationId)
    ));
    const group = [task];
    for (const other of connected) {
      group.push(...other);
      groups.splice(groups.indexOf(other), 1);
    }
    groups.push(group);
  }
  for (const group of groups) {
    const members = new Map();
    const entries = [];
    // A parent/child link or a shared explicit collaboration id is a relationship.
    // Multiple agents merely appearing on one task are not: require an explicit
    // collaboration state/collaborator as well as live execution evidence.
    const linked = group.length > 1;
    for (const t of group) {
      const explicit = t.coordinationState === 'active' ||
        Boolean(t.collaborator) || Boolean(t.collaborationId);
      if (!explicit && !linked) continue;
      for (const run of t.runs) {
        if ((explicit || linked) && ACTIVE.has(run.state) && knownRole(run.agent)) entries.push([run.agent, t]);
      }
      if (explicit) {
        const peer = knownRole(t.collaborator || (t.coordinationState === 'active' ? t.sender : ''));
        if (peer) entries.push([peer, t]);
      }
    }
    for (const [role, task] of entries) if (!members.has(role)) members.set(role, task);
    if (members.size < 2) continue;
    for (const task of group) formal.add(task.id);
    record('joint', entries);
    assign('joint', group.map(t => t.id).sort().join('|'), [...members]);
  }

  const coachingList = new Map();
  for (const task of current) {
    const sender = knownRole(task.sender);
    if (sender && !formal.has(task.id) &&
        task.runs.some(run => run.agent !== sender)) {
      if (!coachingList.has(sender)) coachingList.set(sender, []);
      coachingList.get(sender).push(task);
    }
  }
  return { meetings, coachingList, involvement };
}

function actorTasks(agent, current, guided, involvement, pulseFor) {
  const active = new Map();
  const workload = { parallel: 0, running: 0, queued: 0, coaching: 0, attention: 0, active: 0 };
  for (const task of current) {
    const running = task.runs.filter(run => run.agent === agent && run.state === 'running')
      .sort((a, b) => timestamp(b.started_at) - timestamp(a.started_at))[0];
    const queued = task.runs.find(run => run.agent === agent && run.state !== 'running');
    const run = running || queued;
    const coaching = !running && guided.has(task.id);
    const coordination = involvement?.get(task.id);
    const own = task.agent === agent;

    const awaiting = (own || knownRole(task.sender) === agent) &&
      (task.mode === 'paused' ? 'paused' : task.state === 'awaiting_round' ? 'awaiting' : null);
    const status = (running && 'running') || (queued && 'queued') || (coaching && 'coaching') ||
      coordination || awaiting;
    if (!status || active.has(task.id)) continue;
    const attention = coordination === 'needs' || coordination === 'review' ? coordination : null;
    const role = run ? 'executor' : coaching ? 'coach' :
      coordination === 'review' ? 'reviewer' : 'participant';
    active.set(task.id, {
      ...task, status, role, attention, pulse: running ? pulseFor(task, running) : null,
      ...(run ? { agent, state: run.state, log: run.log, round: run.round ?? task.round,
        model: run.model, reviewing: Boolean(run.reviewRun),
        source: run.source, mode: running ? 'work' : 'queued' } : {})
    });
    if (running) workload.running++;
    if (queued && !running) workload.queued++;
    if (coaching) workload.coaching++;
    if (running) workload.parallel++;
    if (attention) workload.attention++;
  }
  const activeTasks = [...active.values()].sort((a, b) => taskPriority(a) - taskPriority(b));
  workload.active = activeTasks.length;
  return { activeTasks, workload };
}
function firstLine(value) {
  return String(value || '')
    .split(/\r?\n/, 1)[0]
    .trim();
}
function notePath(root, dir, entry, fallback) {
  const candidates = [entry, path.basename(entry || '')]
    .concat(Array.isArray(fallback) ? fallback : [fallback])
    .filter(Boolean);
  for (const candidate of candidates) {
    const local = existing(dir, candidate);
    if (local) return slash(path.relative(root, local));
  }
  return null;
}
function logPath(root, dir, entry, fallback) {
  const actual = entry ? existing(dir, entry) || existing(root, entry) : existing(dir, fallback);
  return actual ? slash(path.relative(root, actual)) : null;
}
function supervisorState(state, pid) {
  if (ACTIVE.has(state) && Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e.code === 'ESRCH') return 'needs_recovery';
    }
  }
  return state;
}

// Read the same optional usage snapshots as the core quota checker.
function readQuotas(root, now) {
  const stateDir = process.env.AGENTDECK_STATE_DIR || path.join(root, '.agentdeck', 'state');
  const config = process.env.AGENTDECK_AGENTS_CONFIG || ['agents.local.yaml', 'agents.yaml', 'agents.example.yaml']
    .map(name => path.join(stateDir, name)).find(file => fs.existsSync(file));
  if (!config) return new Map();
  try {
    const coreRequire = require('node:module').createRequire(path.join(__dirname, '../../../.agentdeck/core/package.json'));
    const { agents } = coreRequire('yaml').parse(fs.readFileSync(config, 'utf8')) || {};
    const quotas = new Map();
    for (const [agent, adapter] of Object.entries(agents || {})) {
      const usage = adapter?.usage;
      if (typeof usage?.file !== 'string' || !usage.file.trim()) continue;
      try {
        const report = JSON.parse(fs.readFileSync(path.resolve(stateDir, usage.file), 'utf8'));
        const age = now - Date.parse(report?.observedAt);
        if (typeof report?.observedAt !== 'string' || !Array.isArray(report.windows)) continue;
        const fresh = age >= 0 && age <= 15 * 60_000;
        const threshold = usage.threshold ?? 7;
        const windows = report.windows.filter(window =>
          typeof window?.name === 'string' && window.name.trim() &&
          Number.isFinite(window.remainingPercent) && window.remainingPercent >= 0 &&
          window.remainingPercent <= 100 && (window.resetsAt === undefined ||
            typeof window.resetsAt === 'string' && Date.parse(window.resetsAt) > now)
        ).map(({ name, remainingPercent, resetsAt }) => ({
          name, resetsAt,
          ...(fresh || resetsAt && remainingPercent <= threshold
            ? { percent: remainingPercent } : { lastObservedPercent: remainingPercent })
        }));
        if (!windows.length) continue;
        const lowest = Math.min(...windows.map(window => window.percent ?? Infinity));
        quotas.set(agentKey(agent), {
          windows, threshold, observed: report.observedAt,
          state: lowest === 0 ? 'depleted' : lowest <= threshold ? 'low' : fresh ? 'ok' : 'unknown'
        });
      } catch {
        // Treat an unavailable or invalid report as unknown for this agent.
      }
    }
    return quotas;
  } catch {
    return new Map();
  }
}

function recentGeminiActivity(at, now) {
  return at > 0 && at <= now && now - at <= GEMINI_ACTIVE_MS;
}

function geminiSessions(rows) {
  const sessions = new Map();
  for (const row of rows) {
    const count = row.step_count;
    if (!row.conversation_id || !Number.isSafeInteger(count) || count < 0) continue;
    const numeric = Number(row.last_modified_time);
    const when = Number.isFinite(numeric)
      ? (numeric > 0 && numeric < 1e11 ? numeric * 1000 : numeric)
      : timestamp(row.last_modified_time);
    const other = sessions.get(row.conversation_id);
    if (!other || when > other.when || (when === other.when && count > other.count))
      sessions.set(row.conversation_id, { when, count });
  }
  return sessions;
}

function observeGemini(root, cache, now, previous) {
  const sources = [];
  let stale = false;
  let lastStepAt = previous?.lastStepAt || 0;
  for (const client of ['antigravity','antigravity-cli']) {
    const file = path.join(root, client, 'conversation_summaries.db');
    const before = cache.get(file);
    let source = before;
    try {
      const snapshot = readSnapshot(file, before?.snapshot, db => db.prepare(
        'SELECT conversation_id, step_count, last_modified_time FROM conversation_summaries'
      ).all());
      if (snapshot !== before?.snapshot) {
        const sessions = geminiSessions(snapshot.rows);
        // A newly seen session or a replaced database is only a baseline.
        // Growth is evidence when two recent reads observed the same database.
        if (snapshot.fileId && snapshot.fileId === before?.snapshot?.fileId &&
            recentGeminiActivity(before.readAt, now)) {
          for (const [id, row] of sessions) {
            const old = before.sessions.get(id);
            if (old && row.count > old.count && row.when >= old.when && row.when <= now) {
              lastStepAt = now;
              break;
            }
          }
        }
        source = { snapshot, sessions, readAt: now };
        cache.set(file, source);
      } else {
        source.readAt = now;
      }
    } catch { stale = true; }
    if (source?.snapshot?.state === 'ok') sources.push(source);
  }
  const available = sources.length;
  stale ||= available < 2;
  if (previous?.report.stale === stale && previous.sources.length === available &&
      sources.every((source, i) => source === previous.sources[i])) return previous;

  const latest = new Map();
  let latestModifiedMs = 0;
  for (const source of sources) {
    for (const [id, row] of source.sessions) {
      if (row.when <= now) latestModifiedMs = Math.max(latestModifiedMs, row.when);
      const other = latest.get(id);
      if (!other || row.when > other.when || (row.when === other.when && row.count > other.count)) latest.set(id, row);
    }
  }
  const report = { available, stale, sessions: latest.size,
    steps: [...latest.values()].reduce((total, row) => total + row.count, 0) };
  return { sources, report, latestModifiedMs, lastStepAt };
}

function geminiActivity(root, cache = new Map()) {
  return observeGemini(root, cache, Date.now()).report;
}

class OfficeStore {
  constructor(root, options = {}) {
    this.root = fs.realpathSync(root);
    this.lang = detectLang(this.root);
    this.inbox = inboxLabel(this.lang, this.root);
    this.numbering = readNumbering(this.root);
    this.raw = path.join(this.root, '.agentdeck', 'raw');
    this.sqlFile = path.join(this.root, '.agentdeck/state', 'agentdeck.db');
    this.heartbeatFile = path.join(this.root, '.agentdeck/state', 'remote-heartbeat.json');
    this.options = options;
    this.executionInactivityMs = executionInactivityMs(this.root, options);
    this.cache = new Map();
    this.anchorHints = new Map();
    this.modelHints = new Map();
    this.notes = new Set();
    this.runs = new Set();
    this.legacy = new Map();
    this.watchers = new Map();
    this.closed = false;
    this.lastQuota = 0;
    this.geminiCache = new Map();
    this.geminiRoot = options.geminiHome || path.join(os.homedir(), '.gemini');
  }
  index() {
    const warnings = [];
    try {
      const rawFiles = filesBelow(
        this.raw,
        4,
        (n) => n.endsWith('.run.json') || /^round-\d+_(?:codex|claude|antigravity|gemini)\.jsonl$/i.test(n)
      );
      this.runs = new Set(rawFiles.filter((f) => f.endsWith('.run.json')));
      this.legacy.clear();
      for (const file of rawFiles) {
        const match = /^round-(\d+)_(codex|claude|antigravity|gemini)\.jsonl$/i.exec(path.basename(file));
        if (!match) continue;
        const rel = path.relative(this.raw, path.dirname(file)),
          round = Number(match[1]);
        if (!this.legacy.has(rel) || this.legacy.get(rel).round < round)
          this.legacy.set(rel, { file, round, agent: agentKey(match[2]) });
      }
    } catch (e) {
      warnings.push(e.message);
    }
    try {
      this.notes = new Set(
        AREAS.flatMap((area) =>
          filesBelow(path.join(this.root, area), 3, (n) =>
            n.endsWith('.md') && !TRANSCRIPT_NAMES.has(n) && !n.startsWith('交互记录') &&
            !/^Transcript(?:[-_ ]?\d+)?\.md$/i.test(n))
        )
      );
    } catch (e) {
      warnings.push(e.message);
    }
    this.indexWarning = warnings.join(' · ');
    for (const key of this.anchorHints.keys())
      if (!this.notes.has(key)) this.anchorHints.delete(key);
    for (const key of this.cache.keys())
      if (!this.notes.has(key) && !this.runs.has(key) && key !== this.heartbeatFile) this.cache.delete(key);
  }
  readCached(file, json) {
    const previous = this.cache.get(file);
    try {
      const info = stat(file);
      const signature = stamp(info);
      if (signature === '-') {
        this.cache.delete(file);
        return null;
      }
      if (previous?.signature === signature) return previous.value;
      const header = json ? null : readRange(file, 0, 64 * 1024).toString('utf8');
      const value = json
        ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
        : frontmatter(header);
      // Larger cards may have their history heading beyond the header window.
      const anchor = !json && Number(info.size) <= 64 * 1024 ? anchorFromText(header, this.lang) : null;
      this.cache.set(file, { signature, value, anchor, modified: Number(info.mtimeMs) });
      return value;
    } catch (error) {
      this.rawWarning = error.message;
      return previous?.value || null;
    }
  }
  modelHint(relative, agent, since = '') {
    if (!relative) return '';
    const file = existing(this.root, relative);
    if (!file) return '';
    try {
      const info = stat(file), size = Number(info?.size || 0);
      if (!size || (since && Number(info.mtimeMs) < timestamp(since))) return '';
      const signature = stamp(info) + '/' + since;
      const previous = this.modelHints.get(relative);
      if (previous?.signature === signature) return previous.model;
      const offset = agent === 'gemini' ? Math.max(0, size - TAIL) : 0;
      const output = readRange(file, offset, Math.min(size, TAIL)).toString('utf8');
      let model = '';
      if (agent === 'gemini') {
        model = antigravityLogModel(output, since);
      } else {
        for (const line of output.split('\n')) {
          const event = logJson(line);
          model = (event?.type === 'system' && event.subtype === 'init' && event.model) || event?.message?.model || '';
          if (model) break;
        }
      }
      this.modelHints.set(relative, { signature, model });
      return model;
    } catch (error) {
      this.rawWarning = error.message;
      return '';
    }
  }
  // Last readable action line from a run log, cached by file stamp.
  actionHint(relative, lang = 'zh') {
    if (!relative) return '';
    const file = existing(this.root, relative);
    if (!file) return '';
    try {
      const info = stat(file), size = Number(info?.size || 0);
      if (!size) return '';
      const signature = stamp(info);
      this.actionHints ||= new Map();
      const previous = this.actionHints.get(relative);
      if (previous?.signature === signature) return previous.action;
      const output = readRange(file, Math.max(0, size - ACTION_TAIL), Math.min(size, ACTION_TAIL)).toString('utf8');
      let action = '';
      const lines = output.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        action = logActionLabel(lines[i], lang);
        if (action) break;
      }
      this.actionHints.set(relative, { signature, action });
      return action;
    } catch (error) {
      this.rawWarning = error.message;
      return '';
    }
  }
  // Optional remote compute lights. Missing config stays silent (no lights at all).
  remoteLights(now) {
    const file = this.options.remoteTargetsPath ||
      path.join(this.root, '.agentdeck/state', 'remote-targets.local.json');
    let configured = false;
    try {
      configured = fs.existsSync(file);
    } catch {
      configured = false;
    }
    if (!configured) return null;
    return this.remoteLightsFromCache(now);
  }
  remoteLightsFromCache(now) {
    const base = path.join(this.root, '.agentdeck', 'raw', 'remote');
    const lights = [];
    try {
      if (!fs.existsSync(base)) return lights;
      for (const target of fs.readdirSync(base, { withFileTypes: true })) {
        if (!target.isDirectory()) continue;
        const dir = path.join(base, target.name);
        let newest = null;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          const file = path.join(dir, entry.name);
          const info = stat(file);
          if (!info) continue;
          if (!newest || Number(info.mtimeMs) > Number(newest.info.mtimeMs)) newest = { file, info };
        }
        if (!newest) continue;
        let state = 'stale';
        try {
          const cached = JSON.parse(fs.readFileSync(newest.file, 'utf8').replace(/^\uFEFF/, ''));
          const data = cached?.data || {};
          const gpus = Array.isArray(data?.gpu?.gpus) ? data.gpu.gpus : [];
          const busy = gpus.some(gpu => Number(gpu?.utilization_percent) > 5);
          const age = now - Number(newest.info.mtimeMs);
          if (age <= REMOTE_LIGHT_STALE_MS) state = busy ? 'busy' : 'idle';
          else state = 'stale';
        } catch {
          state = 'stale';
        }
        lights.push({ id: target.name, state });
      }
    } catch {
      return lights;
    }
    return lights.sort((a, b) => a.id.localeCompare(b.id)).slice(0, 4);
  }
  pulse(task, run, now) {
    const startedAt = run?.started_at || '';
    const startMs = timestamp(startedAt);
    const running = ACTIVE.has(run?.state || task?.state) && run?.state !== 'queued' && task?.state !== 'queued';
    const elapsedMs = startMs ? Math.max(0, now - startMs) : null;
    const log = run?.log || task?.log || '';
    const action = running ? this.actionHint(log, this.lang) : '';
    const label = [running ? labelsFor(this.lang).running + (elapsedLabel(elapsedMs) || '—') : '', action].filter(Boolean).join(' · ');
    return {
      ...(running && elapsedMs !== null ? { elapsedMs } : {}),
      ...(action ? { action } : {}),
      ...(label ? { label } : {})
    };
  }
  snapshot(discover = true) {
    this.rawWarning = '';
    if (discover) this.index();
    this.rawWarning = this.indexWarning || '';
    const now = (this.options.now || Date.now)();
    if (!this.quotas || now - this.lastQuota > 60000) {
      this.quotas = this.options.quota === false ? new Map() : readQuotas(this.root, now);
      this.lastQuota = now;
    }
    const geminiEnabled = this.options.quota !== false;
    if (geminiEnabled) this.gemini = observeGemini(this.geminiRoot, this.geminiCache, now, this.gemini);
    const geminiActive = geminiEnabled && (
      recentGeminiActivity(this.gemini.latestModifiedMs, now) || recentGeminiActivity(this.gemini.lastStepAt, now));
    let health;
    try {
      this.sql = readTaskRows(this.sqlFile, this.sql);
      this.sqlExtras = readTaskExtras(this.sqlFile, this.sqlExtras, now);
      health = this.sql.state;
    } catch (e) {
      health = 'stale';
      this.sqlError = e.message;
    }
    const notes = new Map(),
      mirrors = new Map(),
      cardTaskIds = new Set();
    const workbenchEntries = [];
    const coordinatorRefs = new Set();
    const coordinatorRawKeys = new Set();
    for (const file of this.notes) {
      const data = this.readCached(file, false);
      if (data?.task_id) cardTaskIds.add(data.task_id);
      if (data && (data.task_id || cardKinds.coordinators.includes(data.ad_type) || SUMMARY_NAMES.has(path.basename(file)))) {
        workbenchEntries.push({
          file: slash(path.relative(this.root, file)), data, modified: this.cache.get(file)?.modified,
        });
      }
      if (cardKinds.coordinators.includes(data?.ad_type)) {
        for (const ref of [data.task_id, data.code, slash(path.relative(this.root, file))].filter(Boolean)) coordinatorRefs.add(ref);
        if (data.raw_key) coordinatorRawKeys.add(slash(data.raw_key));
        continue;
      }
      if (data?.task_id && data.source !== 'python') mirrors.set(data.task_id, { file, data });
      if (data?.source === 'python' && data.raw_key && within(this.root, path.resolve(this.root,data.raw_key)))
        notes.set(path.join(this.root,data.raw_key), {file,data});
      if (data && SUMMARY_NAMES.has(path.basename(file))) notes.set(path.dirname(file), { file, data });
    }
    const tasks = [];
    const runEvidence = new Map();
    // SQL workflow timestamps can predate this worker by many rounds.
    // The query returns newest runs first. A dispatch row alone cannot prove liveness.
    const dispatchByTask = new Map();
    for (const run of this.sqlExtras?.rows?.runs || []) {
      if (run.execution_kind === 'dispatch' && run.status === 'running' && !dispatchByTask.has(run.task_id)) {
        dispatchByTask.set(run.task_id, run);
      }
    }
    const rememberRun = (task, runId, pid) => {
      // A workflow mirror can be running indefinitely without a worker.
      if (!task.agent || !Number.isSafeInteger(pid) || pid <= 0 || task.state !== 'running') return;
      const key = task.task_id || task.group || task.id;
      if (!runEvidence.has(key)) runEvidence.set(key, []);
      runEvidence.get(key).push({
        id: runId, agent: task.agent, source: task.source, state: task.state,
        model: task.model, log: task.log, round: task.round,
        started_at: task.started_at, pid
      });
    };
    const sqlRows = new Map((this.sql?.rows || []).map((r) => [r.id, r]));
    const liveSqlIds = new Set(sqlRows.keys());
    for (const row of sqlRows.values()) {
      if (coordinatorRefs.has(slash(row.mirror_path || '')) ||
          (row.no_card && coordinatorRefs.has(row.parent_id))) coordinatorRefs.add(row.id);
    }
    for (const [id, { data }] of mirrors)
      if (!sqlRows.has(id))
        sqlRows.set(id, {
          id,
          agent: data.agent,
          status: data.status,
          title: data.title,
          project_name: data.project,
          updated_at: data.updated_at
        });
    for (const row of sqlRows.values()) {
      if (coordinatorRefs.has(row.id)) continue;
      const mirror = mirrors.get(row.id);
      const mirrorFile = mirror?.file || (row.mirror_path && existing(this.root, row.mirror_path));
      const isPythonMirrorTask =
        Boolean(row.mirror_path) &&
        !row.no_card &&
        !row.worker_pid &&
        /(?:^|[\\/])\.agentdeck[\\/]raw[\\/]by-id[\\/][^\\/]+[\\/]task\.json$/i.test(String(row.task_file || ''));
      if (
        isPythonMirrorTask &&
        !mirrorFile &&
        !cardTaskIds.has(row.id) &&
        !existing(this.root, row.task_file)
      ) {
        continue;
      }
      let changed = false;
      try {
        changed = JSON.parse(row.changed_files_json || '[]').length > 0;
      } catch {
        /* old schema */
      }
      const logDir = path.join(this.root, '.agentdeck/state', 'tasks');
      const key = agentKey(row.agent);
      const task = {
        id: 'sl:' + row.id,
        task_id: row.id,
        source: 'database',
        agent: key,
        code: taskCode(mirror?.data.code, mirrorFile, this.numbering),
        title: firstLine(row.title || row.prompt || row.id),
        sender: row.caller_agent || mirror?.data.sender,
        parentId: row.parent_id,
        project: row.project_name || mirror?.data.project,
        reviewer: mirror?.data.reviewer_agent,
        collaborator: mirror?.data.collaborator_agent,
        collaborationId: mirror?.data.collaboration_id,
        coordinationState: mirror?.data.collaboration_state,
        state: supervisorState(row.status, row.worker_pid),
        review: mirror?.data.review_status,
        checkpoint: row.conversation_closed_at ? 'closed' : undefined,
        updated: row.updated_at || row.finished_at,
        started_at: row.started_at || null,
        senderAgent: row.caller_agent || null,
        mirror:
          mirrorFile && within(this.root, mirrorFile) ? slash(path.relative(this.root, mirrorFile)) : null,
        log: logPath(this.root, logDir, row.log_path, row.id + '.log'),
        dismissed: Boolean(row.dismissed_at),
        noCard: Boolean(row.no_card),
        reworkOf: row.rework_of || null,
        changed
      };
      if (key === 'gemini') {
        const observed = task.state === 'queued' ? '' :
          modelId(row.observed_model) || this.modelHint(task.log, key, row.started_at);
        task.model = observed || modelId(row.model_override) || modelId(row.model);
      }
      tasks.push(task);
      // A detached Markdown mirror can be used for navigation, but it has no live worker.
      if (liveSqlIds.has(row.id) && Number.isSafeInteger(row.worker_pid) && row.worker_pid > 0) {
        const dispatch = dispatchByTask.get(row.id);
        rememberRun({
          ...task, agent: dispatch ? agentKey(dispatch.agent) : task.agent,
          started_at: dispatch?.started_at || null, model: dispatch?.model || task.model
        }, task.id, row.worker_pid);
      }
    }
    const tasksByIdentity = new Map();
    for (const task of tasks)
      if (task.task_id && !tasksByIdentity.has(task.task_id)) tasksByIdentity.set(task.task_id, task);
    const groups = new Map();
    const manifests = [];
    for (const file of this.runs) {
      const r = this.readCached(file, true);
      if (r && typeof r === 'object') manifests.push(r);
      if (!r?.run_id || !r.agent) continue;
      const rel = path.relative(this.raw, path.dirname(file));
      if (coordinatorRefs.has(r.task_id) || coordinatorRawKeys.has(slash(rel))) continue;
      if (![...AREAS, 'by-id'].includes(rel.split(path.sep)[0])) continue;
      if (!groups.has(rel)) groups.set(rel, []);
      groups.get(rel).push({ r, file });
    }
    for (const [rel, items] of groups) {
      const dir = path.join(this.root, rel),
        note = notes.get(dir);
      const meta = note?.data || {};
      items.sort(
        (a, b) =>
          Number(b.r.round) - Number(a.r.round) || timestamp(b.r.started_at) - timestamp(a.r.started_at)
      );
      const active = items.filter((x) => ACTIVE.has(x.r.state));
      const shown = active.length ? active : items.slice(0, 1);
      for (const { r, file } of shown) {
        const key = agentKey(r.agent);
        const rawDir = path.dirname(file);
        const state = supervisorState(r.state, r.pid);
        const t = {
          id: 'py:' + r.run_id,
          task_id: meta.task_id || r.task_id || null,
          group: 'py:' + slash(rel),
          source: 'python',
          agent: key,
          model: r.model || '',
          sender: r.sender || '',
          project: meta.project || r.project,
          reviewer: meta.reviewer_agent || r.reviewer_agent,
          collaborator: meta.collaborator_agent || r.collaborator_agent,
          collaborationId: meta.collaboration_id || r.collaboration_id,
          coordinationState: meta.collaboration_state || r.collaboration_state,
          code: taskCode(meta.code, note?.file, this.numbering),
          title: meta.title || path.basename(dir),
          round: r.round,
          state,
          checkpoint: meta.status,
          review: meta.review_status,
          started_at: r.started_at || null,
          card: note?.data.source === 'python' ? slash(path.relative(this.root, note.file)) : null,
          updated: r.finished_at || r.recovered_at || r.started_at,
          summary: note ? slash(path.relative(this.root, note.file)) : null,
          transcript: notePath(this.root, dir, r.transcript, ['交互记录.md', 'Transcript.md']),
          log: logPath(this.root, rawDir, r.raw_log, path.basename(file, '.run.json') + '.jsonl')
        };
        if (key === 'gemini') {
          t.model = this.modelHint(t.log, key) || modelId(t.model);
        } else if (!t.model && key === 'claude') {
          t.model = this.modelHint(t.log, key);
        }
        rememberRun(t, t.id, r.pid);
        const linked = t.task_id && tasksByIdentity.get(t.task_id);
        if (!linked) {
          tasks.push(t);
          if (t.task_id) tasksByIdentity.set(t.task_id, t);
          continue;
        }
        const id = linked.id;
        const card = t.card || linked.card || linked.mirror || t.summary;
        for (const field of ['code', 'sender', 'parentId', 'project', 'reviewer', 'collaborator', 'collaborationId', 'coordinationState'])
          t[field] ||= linked[field];
        const pythonActive = ACTIVE.has(t.state), previousActive = ACTIVE.has(linked.state);
        if (pythonActive !== previousActive ? pythonActive : timestamp(t.updated) >= timestamp(linked.updated)) {
          Object.assign(linked, t, { id, card });
        } else {
          linked.card = card;
          linked.summary ||= t.summary;
          linked.transcript ||= t.transcript;
          linked.checkpoint ??= t.checkpoint;
          linked.review ??= t.review;
          linked.log ||= t.log;
          for (const field of ['code', 'sender', 'project', 'reviewer', 'collaborator', 'collaborationId', 'coordinationState'])
            linked[field] ||= t[field];
        }
      }
    }
    const vault = this.root;
    // A historical stream identifies its worker, but does not prove a live process.
    for (const [dir, { file, data }] of notes) {
      const rel = path.relative(this.root, dir);
      if (groups.has(rel)) continue;
      const linked = data.task_id && tasksByIdentity.get(data.task_id);
      if (linked) {
        linked.card ||= slash(path.relative(this.root, file));
        linked.code ||= taskCode(data.code, file, this.numbering);
        linked.review ??= data.review_status;
        linked.checkpoint ??= data.status;
        continue;
      }
      const legacy = this.legacy.get(rel);
      const cardAgent = data.source === 'python' ? knownRole(data.agent) : '';
      tasks.push({
        id: 'note:' + slash(rel),
        task_id: data.task_id || null,
        source: 'checkpoint',
        agent: cardAgent || legacy?.agent || agentKey(data.agent),
        code: taskCode(data.code, file, this.numbering),
        title: data.title || path.basename(dir),
        round: legacy?.round,
        project: data.project,
        reviewer: data.reviewer_agent,
        sender: data.sender,
        coordinationState: data.collaboration_state,
        state: data.status === 'in_progress' && !cardAgent ? 'awaiting_round' : data.status,
        checkpoint: data.status,
        review: data.review_status,
        updated: data.updated_at,
        card: data.source === 'python' ? slash(path.relative(this.root, file)) : null,
        summary: slash(path.relative(this.root, file)),
        // Probe both legacy names only when a consumer opens the transcript.
        get transcript() { return notePath(vault, dir, null, ['交互记录.md', 'Transcript.md']); },
        log: legacy ? slash(path.relative(this.root, legacy.file)) : null
      });
      if (data.task_id) tasksByIdentity.set(data.task_id, tasks.at(-1));
    }
    // Interactive SQL runs are real execution evidence even when there is no
    // .run.json manifest (read-only work included). Dispatch rows are already
    // represented by the SQL task row / manifest, so only attach interactive
    // and legacy-unclassified rows here to avoid double evidence.
    const taskRunRows = new Map();
    for (const run of this.sqlExtras?.rows?.runs || []) {
      const kind = String(run.execution_kind || 'unknown').toLowerCase();
      if (!run.task_id || kind === 'dispatch') continue;
      if (!runIsFresh(run, now, this.executionInactivityMs)) continue;
      if (!taskRunRows.has(run.task_id)) taskRunRows.set(run.task_id, []);
      taskRunRows.get(run.task_id).push(run);
    }
    for (const task of tasks) {
      const reviewable = (task.checkpoint || task.state) === 'completed' && task.review === 'pending';
      const fresh = (taskRunRows.get(task.task_id) || []).filter(run =>
        run.execution_kind === 'review' ? reviewable : statusCanBeBusy(task));
      if (!fresh.length) continue;
      for (const run of fresh) {
        const key = task.task_id || task.group || task.id;
        if (!runEvidence.has(key)) runEvidence.set(key, []);
        runEvidence.get(key).push({
          id: 'run:' + run.id,
          agent: agentKey(run.agent),
          source: 'task_run', reviewRun: run.execution_kind === 'review',
          state: 'running',
          model: run.model || '',
          started_at: run.started_at,
          last_activity_at: run.last_activity_at || run.started_at,
          log: task.log
        });
      }
    }
    tasks.sort((a, b) => timestamp(b.updated) - timestamp(a.updated) || a.id.localeCompare(b.id));
    // Stale no_card slices: a subagent slice without its own card belongs to a
    // parent controller. Retired parents, superseded rework targets and retried
    // siblings must not keep showing up as 需处理 / 待复核 noise.
    const byTaskId = new Map();
    for (const task of tasks) if (task.task_id && !byTaskId.has(task.task_id)) byTaskId.set(task.task_id, task);
    const reworkTargets = new Set(tasks.map(task => task.reworkOf).filter(Boolean));
    const RETIRED = new Set(['closed', 'completed', 'cancelled', 'deferred', 'dismissed']);
    const FRESH_SIBLING = new Set(['running', 'queued', 'completed']);
    const staleNoCard = new Set();
    for (const task of tasks) {
      if (!task.noCard) continue;
      const parent = task.parentId ? byTaskId.get(task.parentId) : null;
      if (parent && (RETIRED.has(parent.state) || RETIRED.has(parent.checkpoint))) {
        staleNoCard.add(task);
        continue;
      }
      if (task.task_id && reworkTargets.has(task.task_id)) {
        staleNoCard.add(task);
        continue;
      }
      if (ISSUES.has(task.state)) {
        const updated = timestamp(task.updated);
        const newer = tasks.some(other => {
          if (other === task || !other.noCard || other.agent !== task.agent) return false;
          if ((other.parentId || null) !== (task.parentId || null)) return false;
          if (!FRESH_SIBLING.has(other.state)) return false;
          const otherUpdated = timestamp(other.updated);
          if (otherUpdated !== updated) return otherUpdated > updated;
          return Boolean(task.task_id && other.task_id && other.task_id > task.task_id);
        });
        if (newer) staleNoCard.add(task);
      }
    }
    for (const task of tasks) {
      task.card ||= task.mirror || task.summary || null;
      task.interactionAnchor = interactionAnchor(this.root, task.card, this.anchorHints, this.lang, this.cache);
      const records = runEvidence.get(task.task_id || task.group || task.id) || [];
      const live = records.filter(r => ACTIVE.has(r.state));
      const python = live.filter(r => r.source === 'python');
      // A SQL row and Python manifest can report the same assignment. A live SQL
      // sibling needs distinct process evidence when Python also owns this task.
      let taskRuns = live.filter(r => r.source === 'task_run' || r.source === 'python' || !python.length ||
        (Number.isSafeInteger(r.pid) && r.pid > 0 &&
          python.every(p => p.agent !== r.agent && Number.isSafeInteger(p.pid) && p.pid !== r.pid)));
      if (!statusCanBeBusy(task)) {
        // Completed/review/wait cards stop showing interactive residuals and
        // mirror-only statuses, but a live dispatch worker remains visible.
        taskRuns = taskRuns.filter(run =>
          run.reviewRun || run.source === 'python' ||
          (run.source === 'database' && Number.isSafeInteger(run.pid) && run.pid > 0));
      }
      task.runs = taskRuns.map(({ pid, ...run }) => run);
      task.executionActive = task.runs.length > 0;
      if (staleNoCard.has(task)) {
        task.mode = null;
        task.stale = true;
      } else {
        task.mode = displayMode(task, now);
      }
      // Closed work must never surface as an active card, even when a stale manifest says otherwise.
      if (!isCurrent(task)) {
        task.pulse = null;
        continue;
      }
      // Runtime belongs to an actor. Never attach one actor's clock to a shared card.
      task.pulse = null;
    }
    const remoteLights = this.remoteLights(now);
    const current = tasks.filter(task => isCurrent(task) && !staleNoCard.has(task));
    const taskById = new Map(tasks.map(task => [task.id, task]));
    const { meetings, coachingList, involvement } = coordination(current);
    const unknown = { state: 'unknown' };
    const knownProjects = [...new Set(tasks.map(task => task.project).filter(Boolean))].sort();

    const actors = ROSTER.map(([agent, name]) => {
      const labels = labelsFor(this.lang);
      const mine = current.filter(t => (!t.executionActive && t.agent === agent) || t.runs.some(r => r.agent === agent));
      const meeting = meetings.get(agent);
      const coaching = coachingList.get(agent) || [];
      const guided = new Set(coaching.map(task => task.id));
      const coachingTargets = ROSTER.map(([role]) => role).filter(role => role !== agent &&
        coaching.some(task => task.runs.some(run => run.agent === role && ACTIVE.has(run.state))));
      const { activeTasks, workload } = actorTasks(agent, current, guided, involvement.get(agent), (task, run) => this.pulse(task, run, now));
      const localWork = agent === 'gemini' && geminiActive && !meeting && !workload.parallel && !workload.coaching;
      const ownActive = activeTasks.find(task => task.role === 'executor');
      const own = ownActive || mine.find(t => !t.stale && isCurrent(t) && t.mode) ||
        mine.find(t => !t.stale && t.card) || mine.find(t => !t.stale) || mine[0];
      const task = localWork ? null : meeting?.task || taskById.get(activeTasks[0]?.id) || own || null;
      const activeModel = ownActive?.status === 'awaiting' ? '' : ownActive?.model;
      const quota = this.quotas.get(agent) || unknown;
      const mode = (meeting && (meeting.kind === 'joint' ? 'work' : meeting.kind)) ||
        ((workload.running || workload.coaching) && 'work') || (workload.queued && 'queued') ||
        (activeTasks.some(task => task.attention === 'needs') && 'needs') ||
        (activeTasks[0]?.status === 'paused' && 'paused') ||
        (['low', 'depleted'].includes(quota.state) ? 'tired' : health === 'stale' || this.rawWarning ? 'unknown' : 'idle');
      const related = new Map(activeTasks.map(task => [task.id, taskById.get(task.id)]));
      for (const t of mine) related.set(t.id, t);
      const ownPulse = activeTasks.find(task => task.pulse)?.pulse || null;
      return {
        key: agent, agent, name, mode,
        zone: meeting ? 'meeting' : workload.parallel || workload.coaching ? 'work' : 'lounge',
        meeting: meeting ? { id: meeting.id, kind: meeting.kind } : null,
        skin: agent,
        label: meeting?.kind === 'joint' ? labels.joint :
          meeting?.kind === 'needs' ? labels.needsHelp : workload.coaching && !workload.running ? labels.coaching :
          mode === 'work' && ownActive?.reviewing ? labels.reviewing :
          mode === 'tired' && quota.state === 'depleted' ? labels.quotaOut : (labels[mode] || labels.unknown),
        ...(activeModel ? { model: activeModel } : {}),
        ...(ownPulse ? { pulse: ownPulse } : {}),
        ...(remoteLights ? { remoteLights } : {}),
        task, tasks: [...related.values()], activeTasks, workload, coachingTargets,
        ...(agent === 'gemini' && geminiEnabled ? { activity: this.gemini.report, localWork } : {}),
        quota
      };
    });
    // Every Python manifest under .agentdeck/raw counts, including standalone
    // runs without a card (matching telemetry.ts), not only card-linked dirs.
    const projectByTaskId = new Map();
    const usableProject = (value) => {
      const s = typeof value === 'string' ? value.trim() : '';
      return !s || ['null', 'none', 'undefined', '~'].includes(s.toLowerCase()) ? '' : s;
    };
    for (const [, entry] of notes) {
      const id = entry?.data?.task_id, project = usableProject(entry?.data?.project);
      if (id && project) projectByTaskId.set(id, project);
    }
    for (const [id, entry] of mirrors) {
      const project = usableProject(entry?.data?.project);
      if (project) projectByTaskId.set(id, project);
    }
    const rawRunsForTelemetry = [];
    for (const runObj of manifests) {
      const sMs = Date.parse(runObj.started_at || '');
      const fMs = Date.parse(runObj.finished_at || '');
      const taskId = typeof runObj.task_id === 'string' ? runObj.task_id.trim() : '';
      rawRunsForTelemetry.push({
        ...runObj,
        project: projectByTaskId.get(taskId) || runObj.project_name || runObj.project || '',
        duration_sec: Number.isFinite(sMs) && Number.isFinite(fMs) && fMs >= sMs ? (fMs - sMs) / 1000 : null,
      });
    }
    const telemetry = buildTelemetryPayload(
      this.sqlExtras?.rows || {}, sqlRows, rawRunsForTelemetry, now, this.lang, this.numbering, this.inbox);
    // Historical staging is audit evidence. Filter before limiting alerts or counting.
    const inactive = new Set(coordinatorRefs);
    const finished = new Set(['closed', 'completed', 'cancelled', 'archived']);
    for (const row of sqlRows.values()) if (finished.has(row.status)) inactive.add(row.id);
    for (const { data } of workbenchEntries) {
      if (finished.has(data.status)) {
        if (data.task_id) inactive.add(data.task_id);
        if (data.code) inactive.add(data.code);
      }
    }
    const extras = this.sqlExtras?.rows || {};
    const staged = extras.staged?.filter(row => !inactive.has(row.task_id));
    const pendingAlerts = buildPendingAlerts({ ...extras, staged }, sqlRows, this.lang, coordinatorRefs);
    const stagedByTask = extras.stagedByTask?.filter(({ taskId }) => !inactive.has(taskId));
    const executionTaskIds = new Set(
      tasks
        .filter(task => task.executionActive && task.task_id && isCurrent(task) && !staleNoCard.has(task))
        .map(task => task.task_id)
    );
    const workbench = buildWorkbench({
      entries: workbenchEntries, now, inbox: this.inbox, pendingAlerts, timestamp,
      stagedByTask, liveTaskIds: liveSqlIds, executionTaskIds,
      stagedCount: stagedByTask?.reduce((total, row) => total + row.count, 0) ?? 0,
      taskCode: (code, file) => taskCode(code, file, this.numbering),
    });
    return {
      actors,
      tasks,
      projects: knownProjects,
      lang: this.lang,
      remoteLights,
      telemetry,
      workbench,
      pendingAlerts: { ...pendingAlerts, handoffs: pendingAlerts.handoffs.slice(0, 20) },
      health: {
        sql: health,
        sqlError: health === 'stale' ? this.sqlError : '',
        raw: this.rawWarning ? 'stale' : 'ok',
        rawError: this.rawWarning
      }
    };
  }
  start(send) {
    this.send = send;
    const refresh = (discover) => {
      if (this.closed) return;
      try {
        this.latest = this.snapshot(discover);
        send(this.latest);
      } catch (e) {
        this.options.onError?.(e.message);
      }
    };
    const watch = () => {
      for (const [dir, recursive] of [
        [this.raw, true],
        [path.dirname(this.sqlFile), false],
        ...AREAS.map((a) => [path.join(this.root, a), true])
      ]) {
        if (this.watchers.has(dir) || !fs.existsSync(dir)) continue;
        try {
          const watcher = fs.watch(dir, { recursive }, (event, name) => {
            if (
              !name ||
              /\.run\.json$|(?:^|[\\/])agentdeck\.db(?:-wal|-journal)?$|(?:^|[\\/])remote-heartbeat\.json$|\.md$/i.test(String(name)) ||
              (event === 'rename' && !path.extname(String(name)))
            ) {
              if (!this.debounce)
                this.debounce = setTimeout(() => {
                  this.debounce = null;
                  refresh(true);
                }, 250);
            }
          });
          watcher.on('error', () => {
            watcher.close();
            this.watchers.delete(dir);
          });
          this.watchers.set(dir, watcher);
        } catch {
          /* the periodic scan covers unavailable watchers */
        }
      }
    };
    watch();
    refresh(true);
    this.active = setInterval(() => refresh(false), 2000);
    this.rescan = setInterval(() => {
      watch();
      refresh(true);
    }, 30000);
  }
  close() {
    this.closed = true;
    clearTimeout(this.debounce);
    clearInterval(this.active);
    clearInterval(this.rescan);
    this.debounce = this.active = this.rescan = null;
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    this.cache.clear();
    this.modelHints.clear();
    this.send = null;
  }
}

class LogTail {
  constructor(root, relative) {
    this.root = fs.realpathSync(root);
    const dir = relative?.startsWith('.agentdeck/raw/')
      ? '.agentdeck/raw'
      : relative?.startsWith('.agentdeck/state/tasks/')
        ? '.agentdeck/state/tasks'
        : null;
    if (!dir || !/\.(jsonl|log)$/i.test(relative)) throw Error('日志路径无效');
    this.base = path.join(this.root, dir);
    this.file = path.resolve(this.root, relative);
    this.decoder = new StringDecoder('utf8');
    this.offset = 0;
    this.anchor = Buffer.alloc(0);
  }
  read() {
    if (!existing(this.base, this.file)) return { text: '', reset: false };
    const s = stat(this.file),
      size = Number(s.size),
      id = String(s.dev) + '/' + s.ino;
    let reset = this.id !== id || size < this.offset;
    if (!reset && this.anchor.length)
      reset = !this.anchor.equals(readRange(this.file, this.offset - this.anchor.length, this.anchor.length));
    const skipped = size - (reset ? 0 : this.offset) > TAIL;
    if (reset || skipped) {
      this.decoder = new StringDecoder('utf8');
      this.offset = Math.max(0, size - TAIL);
    }
    let bytes = readRange(this.file, this.offset, Math.min(TAIL, size - this.offset));
    this.offset += bytes.length;
    this.id = id;
    this.anchor = readRange(this.file, Math.max(0, this.offset - 48), Math.min(48, this.offset));
    if (skipped) {
      let i = 0;
      while (i < bytes.length && (bytes[i] & 0xc0) === 0x80) i++;
      bytes = bytes.subarray(i);
    }
    return { text: this.decoder.write(bytes), reset: reset || skipped };
  }
}

function serveReader(port, root, options) {
  const store = new OfficeStore(root, { ...options, onError: (message) => port.postMessage({ type: 'error', message }) });
  let tail = null,
    timer = null,
    token = 0;
  const readTail = () => {
    if (!tail) return;
    try {
      const chunk = tail.read();
      if (chunk.text || chunk.reset) port.postMessage({ type: 'tail', token, ...chunk });
    } catch (e) {
      port.postMessage({ type: 'tailError', token, message: e.message });
    }
  };
  port.onmessage = ({ data: msg }) => {
    if (msg.type === 'refreshSnapshot') {
      if (!store.closed) {
        store.quotas = null;
        port.postMessage({ type: 'snapshot', snapshot: store.snapshot(false) });
      }
      return;
    }
    if (msg.type === 'tail' || msg.type === 'close') {
      clearInterval(timer);
      timer = null;
      tail = null;
      token = msg.token;
      if (msg.type === 'close') {
        store.close();
        port.postMessage({
          type: 'closed',
          watchers: store.watchers.size,
          pollers: [store.active, store.rescan, store.debounce, timer].filter(Boolean).length
        });
        port.close();
        return;
      }
      if (msg.file) {
        try {
          tail = new LogTail(store.root, msg.file);
          readTail();
          timer = setInterval(readTail, 350);
        } catch (e) {
          port.postMessage({ type: 'tailError', token, message: e.message });
        }
      }
    }
  };
  store.start((snapshot) => port.postMessage({ type: 'snapshot', snapshot }));
}
module.exports = {
  OfficeStore,
  LogTail,
  readTaskRows,
  geminiActivity,
  readQuotas,
  displayMode,
  detectLang,
  logActionLabel,
  elapsedLabel,
  serveReader,
  TAIL,
  MODE
};
