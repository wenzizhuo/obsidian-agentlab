'use strict';

const path = require('node:path');
const { INBOX_FILTER_KEY } = require('./graph-layout.js');
const { card, cardKinds } = require('../../../.agentdeck/status-contract.json');

const DAY = 86400000;
const { lifecycle } = require('../../../.agentdeck/lifecycle.cjs');
const activeGroupStatus = new Set(['in_progress', 'async', 'completed']);
const rowPriority = (task) => task.attention ? 2 : Number(activeGroupStatus.has(task.status));
const executionActive = (task, executionTaskIds) =>
  Boolean(executionTaskIds?.has(task.taskId) || (task.code && executionTaskIds?.has(task.code)));
const counts = () => ({ in_progress: 0, async: 0, open: 0, blocked: 0, deferred: 0, completed: 0, attention: 0, delivered: 0 });
const isTrue = (value) => String(value).toLowerCase() === 'true';

function taskTitle(title, code) {
  if (!code) return title;
  const identifiers = [code, code.slice(code.indexOf('-') + 1)]
    .filter((value) => value === code || /\./.test(value));
  for (const id of identifiers) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp('^' + escaped + '(?=[\\s:：·—_/-])(?:[\\s:：·—_/-])+', 'i');
    const stripped = title.replace(match, '').trim();
    if (stripped && stripped !== title) return stripped;
  }
  return title;
}

function buildWorkbench({ entries, now, inbox, taskCode, timestamp, pendingAlerts, stagedCount = 0,
  stagedByTask, liveTaskIds = new Set(), executionTaskIds = new Set() }) {
  const projects = new Map();
  const cards = new Map();
  const coordinatorIds = new Set();
  const getProject = (name) => {
    if (!projects.has(name)) {
      projects.set(name, { name, hub: null, updated: 0, counts: counts(), current: 0 });
    }
    return projects.get(name);
  };

  getProject(INBOX_FILTER_KEY);
  for (const { file, data, modified } of entries) {
    const parts = file.split('/');
    const projectFolder = (parts[0] === '项目' || parts[0] === 'Projects') && parts.length >= 3;
    const project = projectFolder ? data.project?.trim() || parts[1] : INBOX_FILTER_KEY;
    if (cardKinds.coordinators.includes(data.ad_type)) {
      for (const ref of [data.task_id, data.code, file].filter(Boolean)) coordinatorIds.add(ref);
    }
    if (projectFolder && data.ad_type === 'project_hub' && parts.length === 3) {
      if (project !== INBOX_FILTER_KEY) {
        const hub = getProject(project);
        hub.hub ||= file;
        hub.updated = Math.max(hub.updated, timestamp(data.updated_at), timestamp(data.initialized_at));
      }
      continue;
    }
    if (cardKinds.coordinators.includes(data.ad_type)) continue;
    if (!data.task_id && !['Summary.md', '断点摘要.md'].includes(parts.at(-1))) continue;
    const { status, flags } = lifecycle(data);
    if (!card.statuses.includes(status)) continue;
    const code = taskCode(data.code, file);
    const title = data.title || path.basename(file, '.md');
    const updated = timestamp(data.updated_at) || modified || 0;
    const review = String(data.review_status || '').trim().toLowerCase();
    const id = data.task_id || code || file;
    const row = {
      file, project, adType: 'task', code: code || '', taskId: data.task_id || '', title: taskTitle(title, code), status, updated, review, agent: data.agent || '',
      async: flags.async,
      blocked: flags.blocked || flags.orphaned || flags.needs_reassignment,
      orphaned: flags.orphaned,
      needsReassignment: flags.needs_reassignment,
      externalState: flags.async ? data.external_result || data.external_state || '' : '',
      needsDecision: flags.needs_decision,
      stagedCommands: Math.max(0, Number(data.staged_commands_count) || 0),
      hasPendingCommands: isTrue(data.has_pending_commands),
      handoffPending: flags.handoff_pending,
      executionActive: false,
    };
    if (!cards.has(id) || cards.get(id).updated < updated) cards.set(id, row);
  }

  const pendingHandoffs = new Set();
  for (const handoff of pendingAlerts.handoffs) {
    if (handoff.taskId) pendingHandoffs.add(handoff.taskId);
    if (handoff.code) pendingHandoffs.add(handoff.code.toLowerCase());
  }
  const commandAlerts = new Map();
  for (const entry of pendingAlerts.stagedCommands) {
    if (entry.taskId) commandAlerts.set(entry.taskId, (commandAlerts.get(entry.taskId) || 0) + 1);
  }
  const commandCounts = new Map(stagedByTask?.map(({ taskId, count }) => [taskId, count]));
  const coordinatorStaged = (stagedByTask ?? []).reduce((total, {taskId, count}) =>
    total + (coordinatorIds.has(taskId) ? count : 0), 0);
  const groups = new Map();
  const totals = counts();
  let stagedOnCards = 0;
  let stagedFromCardsOnly = 0;
  const current = [];
  const recent = [];
  const deferred = [];
  const history = [];
  for (const [id, task] of cards) {
    const state = lifecycle({ status: task.status, reviewStatus: task.review });
    if (state.group === 'history') history.push(task);
    if (task.status === 'cancelled') continue;
    const project = getProject(task.project);
    project.updated = Math.max(project.updated, task.updated);
    const aggregates = [totals, project.counts];
    if (state.delivered) {
      if (task.updated >= now - 7 * DAY && task.updated <= now) {
        for (const aggregate of aggregates) aggregate.delivered++;
        recent.push(task);
      }
      continue;
    }
    if (state.group === 'deferred') {
      for (const aggregate of aggregates) aggregate.deferred++;
      deferred.push(task);
      continue;
    }
    if (!state.current) continue;
    const completed = task.status === 'completed';

    const liveCommandCount = commandCounts.get(id) ?? commandCounts.get(task.code) ??
      commandAlerts.get(id) ?? commandAlerts.get(task.code);
    const liveCommandsKnown = stagedByTask != null && liveTaskIds.has(id);
    if (completed) {
      task.stagedCommands = 0;
      task.hasPendingCommands = false;
    } else if (liveCommandCount !== undefined || liveCommandsKnown) {
      task.stagedCommands = liveCommandCount ?? 0;
      task.hasPendingCommands = task.stagedCommands > 0;
    } else {
      stagedFromCardsOnly += task.stagedCommands;
    }
    task.hasPendingCommands ||= task.stagedCommands > 0;
    task.handoffPending ||= pendingHandoffs.has(id) || pendingHandoffs.has(task.code.toLowerCase());
    task.executionActive = executionActive(task, executionTaskIds);
    const { group: bucket, reason } = lifecycle({ ...task, reviewStatus: task.review });
    task.group = bucket;
    task.reason = reason;
    task.ready = bucket === 'open';
    task.attention = bucket === 'attention';
    for (const aggregate of aggregates) {
      if (task.blocked) aggregate.blocked++;
      else if (task.status === 'completed') aggregate.completed++;
      else if (!task.attention && task.group === 'async') aggregate.async++;
      else if (!task.attention) aggregate[task.status]++;
      if (task.attention) aggregate.attention++;
    }
    project.current++;
    stagedOnCards += task.stagedCommands;
    current.push(task);
    if (!groups.has(task.project)) {
      groups.set(task.project, { name: task.project, updated: 0, active: false, onlyOpen: true });
    }
    const group = groups.get(task.project);
    group.updated = Math.max(group.updated, task.updated);
    // Activity comes from fresh execution evidence, never from in_progress/ownership alone.
    group.active ||= task.executionActive;
    group.onlyOpen &&= task.status === 'open' && !task.attention && !task.hasPendingCommands;
  }
  const byRecency = (a, b) => b.updated - a.updated || a.title.localeCompare(b.title);
  current.sort((a, b) => rowPriority(b) - rowPriority(a) || byRecency(a, b));
  recent.sort(byRecency);
  deferred.sort(byRecency);
  history.sort(byRecency);
  const inboxLast = (a, b) => Number(a.name === INBOX_FILTER_KEY) - Number(b.name === INBOX_FILTER_KEY);
  const byActivity = (a, b) => Number(b.active) - Number(a.active) ||
    inboxLast(a, b) || b.updated - a.updated || a.name.localeCompare(b.name);
  const projectList = [...projects.values()].map((project) => ({
    ...project,
    quiet: project.current === 0,
    active: groups.get(project.name)?.active || false,
  })).sort((a, b) => Number(a.quiet) - Number(b.quiet) || inboxLast(a, b) || byActivity(a, b));
  return {
    inbox, totals: { ...totals, commands: Math.max(stagedOnCards, stagedCount - coordinatorStaged + stagedFromCardsOnly) }, projects: projectList, current, recent, deferred, history,
    groups: [...groups.values()].sort(byActivity).map((group) => ({
      name: group.name, collapsed: group.onlyOpen && group.updated < now - DAY,
    })),
  };
}

module.exports = { buildWorkbench };
