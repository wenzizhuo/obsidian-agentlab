'use strict';

const obsidian = require('obsidian');
const { Plugin, ItemView, Notice, setIcon, TFile, FileSystemAdapter, MarkdownRenderChild, Menu } = obsidian;
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const TYPE = 'deck-office';
const AGENTDECK_GRAPH_TYPE = 'agentdeck-graph';
const LOCAL_GRAPH_TYPE = 'agentdeck-local-graph';
const StatusPickerBase = obsidian.FuzzySuggestModal || class {};

// Bilingual UI strings. `zh` is the source layout and remains the fallback so
// existing zh vaults and tests are unchanged. Values in braces are formatted by
// `format`; tables (`states`, `reviews`, ...) are keyed by status id.
const UI = {
  zh: {
    officeTitle: 'Agent 办公室',
    openTelemetry: '打开 Agent 遥测',
    openOffice: '打开 Agent 办公室',
    graphTitle: 'AgentDeck 图谱',
    localGraph: {
      title: 'AgentDeck 局部图谱', command: '打开 AgentDeck 局部图谱',
      showList: '切换到脉络清单', showGraph: '返回望远镜星图',
      fit: '适应画布', locate: '在全局星图中定位',
      empty: '打开 Markdown 笔记查看关系', noProjects: '暂无项目',
      index: '脉络清单', noRelations: '暂无关联笔记',
      copyHint: '点击复制短号，Shift + 点击复制任务 ID', copied: '已复制', copyFailed: '无法写入剪贴板',
      statuses: { needs_human: '待人工处理', review: '待复核', needs_input: '等待输入' }
    },
    openGraph: '打开 AgentDeck 关系图谱',
    zoomOfficeCommand: '放大/还原办公室',
    restoreLayout: '恢复推荐布局',
    canvasAria: '像素办公室，包含工作区、休息区与会议区',
    actorsAria: '执行端',
    zoomAria: '放大的 Agent 办公室',
    detailAria: '执行端详情',
    reading: '正在读取…',
    statusStale: '状态待更新',
    statusWork: '{n} 工位',
    statusMeeting: '{n} 会议',
    statusRest: '休息中',
    model: '模型',
    remoteUnknown: '远端状态未知',
    remoteCompute: '远端算力',
    pulse: '实时脉搏',
    running: '已运行 ',
    parallel: ' · 并行 {n} 项',
    pendingReview: '含 {n} 项待复核',
    needsAttention: '含 {n} 项需处理',
    close: '关闭',
    refresh: '刷新',
    accountQuota: '账户额度',
    reset: ' · 重置 ',
    lastObserved: '上次 ',
    observed: '最近观测 ',
    activeTasks: '相关任务 · 并行执行',
    switchLog: '切换实时日志',
    openCard: '打开卡片',
    openTaskCard: '打开任务卡',
    progress: '进展记录',
    liveOutput: '实时输出',
    waitingOutput: '等待运行输出…',
    noOutput: '此任务暂无运行输出',
    emptyLocal: '本机活动中 · 暂无关联任务卡',
    emptyIdle: '当前空闲，无进行中任务',
    taskSource: '任务来源',
    sourcePython: 'AgentDeck 派单',
    sourceDatabase: '任务数据库',
    sourceCheckpoint: '断点摘要',
    sender: '派发者',
    senderBy: '{name} 派发',
    notRecorded: '未记录',
    round: '轮次',
    roundN: '第 {n} 轮',
    execState: '执行状态',
    review: '复核',
    recentUpdate: '最近更新',
    localRecord: '本地记录',
    activity: '本机活动 · {sessions} 个会话，{steps} 个步骤',
    activityPartial: '（部分来源）',
    activityEmpty: '本机活动 · 暂无可读会话摘要',
    geminiHint: 'Gemini 额度 · 在 agy 输入 /usage 查看',
    zoomIn: '放大办公室',
    zoomOut: '还原办公室',
    zoom: '放大',
    restore: '还原',
    noteMoved: '笔记已移动，请刷新后重试',
    atlasError: '无法读取办公室角色图集',
    officeFailed: '办公室打开失败 · ',
    copied: '已复制启动命令',
    copyCommand: '一键复制启动命令',
    webHandoff: 'Web 新交接单',
    stagedCommand: '命令已暂存，执行状态待核实',
    dockFailed: '未能在左侧栏建立独立页签组',
    layoutMissing: '推荐布局缺少办公室页签',
    noMatch: '没有匹配的笔记',
    unknown: '状态待确认',
    states: {
      starting: '准备中', queued: '待开始', running: '进行中', async: '外部运行中',
      completed: '待验收', failed: '阻塞告警', blocked: '阻塞告警', launch_failed: '启动失败',
      timed_out: '已超时', interrupted: '已中断', orphaned: '进程失联',
      needs_recovery: '待核对进程', needs_reassignment: '待改派', cancelled: '已取消',
      paused: '暂缓/待拍板', in_progress: '进行中', awaiting_round: '等待下一轮',
      open: '待开始', closed: '已结案', deferred: '暂缓/待拍板'
    },
    reviews: { pending: '待复核', passed: '复核通过', failed: '复核未通过' },
    badges: {
      running: ['进行中', 'work'], queued: ['待开始', 'open'], coaching: ['指导中', 'work'],
      joint: ['协同中', 'work'], review: ['待验收', 'review'], paused: ['暂缓/待拍板', 'deferred'],
      awaiting: ['等待下一轮', 'idle'], open: ['待开始', 'open'], async: ['外部运行中', 'async'],
      deferred: ['暂缓/待拍板', 'deferred'], blocked: ['阻塞告警', 'needs'],
      completed: ['待验收', 'review'], closed: ['已结案', 'closed'], cancelled: ['已取消', 'idle']
    },
    unknownBadge: ['状态待确认', 'idle'],
    roles: { executor: '执行者', coach: '指导者', reviewer: '复核方', participant: '协作方' },
    remoteLights: { busy: '远端忙碌', idle: '远端空闲', stale: '远端离线' },
    blocked: '阻塞',
    needsHelp: '需协助',
    changeStatusCommand: '切换当前卡片状态',
    statusSelectAria: '切换卡片状态',
    quickCloseLabel: '✓ 结案',
    quickCloseTitle: '人工直接验收结案（closed）',
    statusUpdated: '状态已更新：{old} → {next}',
    statusFailed: '状态切换失败：{error}',
    staleChunksWarn: '已结案 · 以下上下文分块可能已过期，建议更新：\n{items}',
    statusPickerPlaceholder: '选择要切换到的目标状态…',
  },
  en: {
    officeTitle: 'Agent Office',
    openTelemetry: 'Open Agent telemetry',
    openOffice: 'Open Agent Office',
    graphTitle: 'AgentDeck Graph',
    localGraph: {
      title: 'AgentDeck Local Graph', command: 'Open AgentDeck Local Graph',
      showList: 'Show relationship list', showGraph: 'Return to telescope graph',
      fit: 'Fit view', locate: 'Locate in AgentDeck Graph',
      empty: 'Open a Markdown note to view its relationships', noProjects: 'No projects yet',
      index: 'Relationship list', noRelations: 'No related notes',
      copyHint: 'Click to copy the code, Shift-click to copy the task ID', copied: 'Copied', copyFailed: 'Could not write to the clipboard',
      statuses: { needs_human: 'Needs attention', review: 'Awaiting review', needs_input: 'Awaiting input' }
    },
    openGraph: 'Open AgentDeck Graph',
    zoomOfficeCommand: 'Zoom / restore office',
    restoreLayout: 'Restore recommended layout',
    canvasAria: 'Pixel office with work, lounge, and meeting areas',
    actorsAria: 'Agents',
    zoomAria: 'Expanded Agent Office',
    detailAria: 'Agent details',
    reading: 'Reading…',
    statusStale: 'Status pending',
    statusWork: '{n} working',
    statusMeeting: '{n} in meeting',
    statusRest: 'Resting',
    model: 'Model',
    remoteUnknown: 'Remote state unknown',
    remoteCompute: 'Remote compute',
    pulse: 'Live pulse',
    running: 'Running ',
    parallel: ' · {n} parallel',
    pendingReview: '{n} awaiting review',
    needsAttention: '{n} need attention',
    close: 'Close',
    refresh: 'Refresh',
    accountQuota: 'Account quota',
    reset: ' · resets ',
    lastObserved: 'last ',
    observed: 'Last observed ',
    activeTasks: 'Related tasks · Running',
    switchLog: 'Switch live log',
    openCard: 'Open card',
    openTaskCard: 'Open task card',
    progress: 'Progress log',
    liveOutput: 'Live output',
    waitingOutput: 'Waiting for run output…',
    noOutput: 'No run output for this task',
    emptyLocal: 'Local activity · no linked task card',
    emptyIdle: 'Idle · no active task',
    taskSource: 'Task source',
    sourcePython: 'AgentDeck dispatch',
    sourceDatabase: 'Task database',
    sourceCheckpoint: 'Checkpoint summary',
    sender: 'Dispatcher',
    senderBy: 'Dispatched by {name}',
    notRecorded: 'Not recorded',
    round: 'Round',
    roundN: 'Round {n}',
    execState: 'Execution state',
    review: 'Review',
    recentUpdate: 'Last updated',
    localRecord: 'Local activity',
    activity: 'Local activity · {sessions} sessions, {steps} steps',
    activityPartial: ' (partial sources)',
    activityEmpty: 'Local activity · no readable session summary',
    geminiHint: 'Gemini quota · run /usage in agy',
    zoomIn: 'Expand office',
    zoomOut: 'Restore office',
    zoom: 'Expand',
    restore: 'Restore',
    noteMoved: 'Note moved; refresh and try again',
    atlasError: 'Unable to load the office character atlas',
    officeFailed: 'Failed to open the office · ',
    copied: 'Start command copied',
    copyCommand: 'Copy start command',
    webHandoff: 'New web handoff',
    stagedCommand: 'Command staged, execution unverified',
    dockFailed: 'Could not create a separate tab group in the left sidebar',
    layoutMissing: 'Recommended layout has no office tab',
    noMatch: 'No matching notes',
    unknown: 'Status pending',
    states: {
      starting: 'Starting', queued: 'Queued', running: 'Running', async: 'Running externally',
      completed: 'Awaiting review', failed: 'Blocked', blocked: 'Blocked', launch_failed: 'Launch failed',
      timed_out: 'Timed out', interrupted: 'Interrupted', orphaned: 'Process lost',
      needs_recovery: 'Process check', needs_reassignment: 'Needs reassignment', cancelled: 'Cancelled',
      paused: 'Deferred', in_progress: 'In progress', awaiting_round: 'Awaiting next round',
      open: 'Open', closed: 'Closed', deferred: 'Deferred'
    },
    reviews: { pending: 'Review pending', passed: 'Review passed', failed: 'Review failed' },
    badges: {
      running: ['Running', 'work'], queued: ['Queued', 'open'], coaching: ['Coaching', 'work'],
      joint: ['Collaborating', 'work'], review: ['Awaiting review', 'review'], paused: ['Deferred', 'deferred'],
      awaiting: ['Awaiting next round', 'idle'], open: ['Open', 'open'], async: ['Running externally', 'async'],
      deferred: ['Deferred', 'deferred'], blocked: ['Blocked', 'needs'],
      completed: ['Awaiting review', 'review'], closed: ['Closed', 'closed'], cancelled: ['Cancelled', 'idle']
    },
    unknownBadge: ['Status pending', 'idle'],
    roles: { executor: 'Executor', coach: 'Coach', reviewer: 'Reviewer', participant: 'Participant' },
    remoteLights: { busy: 'Remote busy', idle: 'Remote idle', stale: 'Remote offline' },
    blocked: 'Blocked',
    needsHelp: 'Needs help',
    changeStatusCommand: 'Change current card status',
    statusSelectAria: 'Change card status',
    quickCloseLabel: '✓ Close',
    quickCloseTitle: 'Close card manually (closed)',
    statusUpdated: 'Status updated: {old} → {next}',
    statusFailed: 'Failed to update status: {error}',
    staleChunksWarn: 'Closed · Related context chunks may be stale:\n{items}',
    statusPickerPlaceholder: 'Select target status…',
  }
};
const ui = lang => UI[lang] || UI.zh;
// Plugin-level language detection mirrors reader.detectLang so the Office view
// renders in the right language before the first worker snapshot arrives.
function detectVaultLang(root) {
  const fromEnv = String(process.env.AGENTDECK_LANG || '').trim().toLowerCase();
  if (fromEnv === 'en' || fromEnv === 'zh') return fromEnv;
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(root, '.agentdeck/state/deck.config.json'), 'utf8').replace(/^\uFEFF/, '')
    );
    const lang = String(config?.lang || '').trim().toLowerCase();
    if (lang === 'en' || lang === 'zh') return lang;
  } catch { /* config is optional */ }
  const has = (relative) => {
    try { return fs.existsSync(path.join(root, relative)); } catch { return false; }
  };
  if (has('Dashboard.md') || has('Projects') || has('Inbox')) return 'en';
  return 'zh';
}
const format = (template, values) =>
  String(template).replace(/\{(\w+)\}/g, (_, key) => (values[key] ?? ''));
const taskBadge = (status, lang) => {
  const table = ui(lang);
  return table.badges[status] || table.unknownBadge;
};
const CLOSED_STATES = new Set(['closed', 'cancelled']);
const isClosedTask = task => CLOSED_STATES.has(task?.state) || CLOSED_STATES.has(task?.checkpoint);
function renderTaskLabel(parent, tag, cls, task) {
  const heading = node(parent, tag, cls, task.title || '');
  if (task.code) {
    const chip = node(heading, 'span', 'ad-code', task.code);
    chip.setAttribute('role', 'button');
    chip.tabIndex = 0;
    heading.prepend?.(chip);
  }
}
const needsBadge = (task, lang) => {
  const table = ui(lang);
  return [
    task.coordinationState !== 'needs_help' && (task.state === 'blocked' || task.checkpoint === 'blocked')
      ? table.blocked : table.needsHelp,
    'needs'
  ];
};
function node(parent, tag, cls, text) {
  const e = parent.ownerDocument.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  parent.append(e);
  return e;
}
function button(parent, cls, text, click) {
  const b = node(parent, 'button', cls, text);
  b.type = 'button';
  b.onclick = click;
  return b;
}
function clockTime(value, lang = 'zh') {
  if (!value) return ui(lang).notRecorded;
  const d = new Date(String(value).replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2+08:00'));
  return Number.isNaN(d.getTime())
    ? value
    : d.toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      });
}
function quotaWindowDetails(quota, lang = 'zh') {
  const table = ui(lang);
  return (quota?.windows || []).map(window => {
    const value = Number.isFinite(window.percent) ? window.percent + '%'
      : table.lastObserved + window.lastObservedPercent + '%';
    const reset = window.resetsAt ? table.reset + clockTime(window.resetsAt, lang) : '';
    return [window.name, value + reset, window.percent];
  });
}
const hiddenRoot = file => file === 'AGENTS.md' || file === 'CLAUDE.md';
function reservedInput(query) {
  return /^(?:AGENTS|CLAUDE)(?:\.md)?$/i.test((query || '').trim().replace(/^\.\//,''));
}
function filterSwitcher(plugin) {
  const core = plugin.app.internalPlugins.getEnabledPluginById('switcher');
  const proto = core?.QuickSwitcherModal?.prototype;
  if (!proto || typeof proto.getSuggestions !== 'function') return;
  function wrap(method, around) {
    const own = Object.getOwnPropertyDescriptor(proto,method);
    const original = proto[method];
    const replacement = function(...args) { return around.call(this,original,...args); };
    proto[method] = replacement;
    plugin.register(() => {
      if (proto[method] !== replacement) return;
      if (own) Object.defineProperty(proto,method,own); else delete proto[method];
    });
  }
  function excluded(item) {
    return hiddenRoot(item?.file?.path || item?.item?.path) ||
      (item?.type === 'unresolved' && reservedInput(item.linktext));
  }
  wrap('getSuggestions', function(get,query) { return get.call(this,query).filter(item => !excluded(item)); });
  wrap('onNoSuggestion', function(show) {
    if (!reservedInput(this.inputEl.value)) return show.call(this);
    this.chooser.setSuggestions(null);
    this.chooser.addMessage(ui(plugin.lang).noMatch);
  });
  wrap('onChooseSuggestion', function(choose,item,event) {
    if (excluded(item) || (!item && reservedInput(this.inputEl.value))) return;
    return choose.call(this,item,event);
  });
}
function activityLabel(a, lang = 'zh') {
  const table = ui(lang);
  return a?.available
    ? format(table.activity, {
        sessions: a.sessions.toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN'),
        steps: a.steps.toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN')
      }) + (a.stale ? table.activityPartial : '')
    : table.activityEmpty;
}
const geminiHint = lang => ui(lang).geminiHint;
// Compact live pulse: elapsed time plus the most recent action, one short line.
function pulseLabel(task, lang = 'zh') {
  const pulse = task?.pulse;
  if (!pulse) return '';
  const parts = [
    Number.isFinite(pulse.elapsedMs) ? ui(lang).running + elapsedText(pulse.elapsedMs) : '',
    pulse.action
  ].filter(Boolean);
  return parts.join(' · ');
}
function elapsedText(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return hours + 'h' + String(minutes).padStart(2, '0') + 'm';
  if (minutes) return minutes + 'm' + String(seconds).padStart(2, '0') + 's';
  return seconds + 's';
}
// Remote compute lights are optional: no config yields an empty array and nothing renders.
function remoteLights(a) {
  const lights = Array.isArray(a?.remoteLights) ? a.remoteLights : [];
  return lights.filter(light => light && light.id).slice(0, 4);
}
// Actor-level highlight is the union of the actor payload and any of its live tasks.
function actorPulse(a, lang = 'zh') {
  return pulseLabel((a?.activeTasks || []).find(task => task.pulse), lang) || pulseLabel(a?.task, lang);
}

function actorQuota(a, lang = 'zh') {
  const table = ui(lang);
  const q = a.quota;
  const windows = quotaWindowDetails(q, lang);
  return {
    text: windows.slice(0, 2).map(([label, , percent]) =>
      Number.isFinite(percent) ? label + ' ' + percent + '%' : '').filter(Boolean).join(' · '),
    state: q?.state,
    details: [
      ...windows.map(([label, value]) => label + ' ' + value),
      q?.observed && table.observed + clockTime(q.observed, lang)
    ].filter(Boolean)
  };
}

class OfficeView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.lang = plugin?.lang || 'zh';
  }
  getViewType() {
    return TYPE;
  }
  getDisplayText() {
    return ui(this.lang).officeTitle;
  }
  get table() {
    return ui(this.lang);
  }
  getIcon() {
    return 'armchair';
  }
  async onOpen() {
    const table = this.table;
    this.containerEl.classList.add('ad-office-host');
    const root = this.contentEl;
    root.replaceChildren();
    root.classList.add('ad-office');
    this.layout = node(root, 'div', 'ad-office-layout');
    const toolbar = node(this.layout, 'div', 'ad-toolbar');
    this.status = node(toolbar, 'span', 'ad-status', table.reading);
    this.status.setAttribute('role', 'status');
    const actions = node(toolbar, 'span', 'ad-toolbar-actions');
    const graphBtn = button(actions, 'ad-icon ad-graph-open-btn', '', () => this.plugin.openGraph?.(true));
    graphBtn.setAttribute('aria-label', table.openGraph);
    graphBtn.setAttribute('title', table.openGraph);
    setIcon(graphBtn, 'git-fork');
    const telemetryBtn = button(actions, 'ad-icon ad-telemetry-open-btn', '', () => this.plugin.openTelemetry(true));
    telemetryBtn.setAttribute('aria-label', table.openTelemetry);
    telemetryBtn.setAttribute('title', table.openTelemetry);
    setIcon(telemetryBtn, 'bar-chart-2');
    this.zoomButton = button(actions, 'ad-icon ad-zoom-button', '', () => this.toggleZoom());
    this.zoomLabel();
    this.stage = node(this.layout, 'div', 'ad-stage');
    this.canvas = node(this.stage, 'canvas', 'ad-world');
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', table.canvasAria);
    this.hotbar = node(this.layout, 'div', 'ad-hotbar');
    this.hotbar.setAttribute('aria-label', table.actorsAria);
    this.zoom = node(root, 'dialog', 'ad-zoom');
    this.zoom.setAttribute('aria-label', table.zoomAria);
    this.zoom.onclose = () => {
      if (!this.zoom.open && this.layout.parentElement === this.zoom)
        root.insertBefore(this.layout, this.zoom);
      this.zoomLabel();
      if (!this.openingNote) this.zoomButton.focus({preventScroll:true});
      this.openingNote = false;
    };
    this.details = node(root, 'dialog', 'ad-detail');
    this.details.setAttribute('aria-label', table.detailAria);
    this.details.onclose = () => {
      this.selected = null;
      this.stopLog();
    };
    this.details.onclick = (e) => {
      if (e.target === this.details) this.details.close();
    };
    root.onkeydown = (event) => {
      if (this.details.open || event.ctrlKey || event.metaKey || event.altKey || !/^[1-4]$/.test(event.key))
        return;
      const actor = this.snapshot?.actors[Number(event.key) - 1];
      if (actor) {
        event.preventDefault();
        this.showActor(actor.key);
      }
    };
    this.scene = new this.plugin.art.OfficeCanvas({
      root: this.stage,
      canvas: this.canvas,
      atlas: this.plugin.atlas,
      snapshot: this.plugin.latest,
      onSelect: (key) => this.openActor(key)
    });
    this.release = this.plugin.subscribe((s) => this.update(s));
  }
  update(s) {
    if (!this.scene) return;
    this.snapshot = s;
    if (s.lang === 'en' || s.lang === 'zh') this.lang = s.lang;
    const table = this.table;
    this.scene.update(s);
    const cards = s.actors.map(a => {
      const quota = actorQuota(a, this.lang);
      const pulse = actorPulse(a, this.lang);
      const lamps = remoteLights(a);
      const summary = [a.name, a.label, this.plugin.art.parallelLabel(a, this.lang), a.model && table.model + ' ' + a.model]
        .filter(Boolean).join(' · ');
      return { a, quota, pulse, lamps, title:[summary, pulse, ...quota.details].filter(Boolean).join('\n') };
    });
    const signature = JSON.stringify(cards.map(({ a, quota, pulse, lamps, title }) =>
      [a.key, a.zone, a.skin, quota.text, quota.state,
        title, a.workload?.parallel, a.workload?.attention, pulse,
        lamps.map(light => light.id + ':' + light.state).join(',')]));
    if (signature !== this.barKey) {
      this.barKey = signature;
      this.hotbar.replaceChildren();
      cards.forEach(({ a, quota, pulse, lamps, title }) => {
        const b = button(this.hotbar, 'ad-avatar', '', () => this.showActor(a.key));
        b.dataset.key = a.key;
        b.dataset.zone = a.zone;
        b.dataset.skin = a.skin;
        b.title = title;
        b.append(this.plugin.art.portrait(b.ownerDocument, this.plugin.atlas, a));
        node(b, 'span', 'ad-agent-name', a.name);
        node(b, 'span', 'ad-agent-state', a.label);
        if (quota.text) {
          const line = node(b, 'span', 'ad-agent-quota', quota.text);
          line.dataset.state = quota.state || 'unknown';
        }
        // Nothing extra is stacked into the 4-column hotbar: pulse text
        // lives in the tooltip, the canvas micro-bubble and the detail modal.
        if (pulse) b.dataset.pulse = pulse;
        if (lamps.length) {
          const lampRow = node(b, 'span', 'ad-agent-lamps');
          for (const light of lamps) {
            const lamp = node(lampRow, 'i', 'ad-remote-lamp');
            lamp.dataset.state = light.state || 'stale';
            lamp.title = (table.remoteLights[light.state] || table.remoteUnknown) + ' · ' + light.id;
          }
        }
        this.plugin.art.updateParallelBadge(node(b, 'span', 'ad-parallel'), a);
        b.setAttribute('aria-label', b.title);
      });
    }
    const working = s.actors.filter(a => a.zone === 'work').length;
    const meeting = s.actors.filter(a => a.zone === 'meeting').length;
    const stale = s.health.sql === 'stale' || s.health.raw === 'stale';
    this.status.textContent = stale ? table.statusStale :
      [
        working && format(table.statusWork, { n: working }),
        meeting && format(table.statusMeeting, { n: meeting }),
        (!working && !meeting) && table.statusRest
      ].filter(Boolean).join(' · ');
    this.status.title = [s.health.sqlError, s.health.rawError].filter(Boolean).join('\n');
    if (this.details.open && this.selected) {
      const a =
        s.actors.find((x) => x.key === this.selected) || s.actors.find((x) => x.agent === this.detailAgent);
      if (a) this.renderActor(a);
      else this.details.close();
    }
  }
  showActor(key) {
    const actor = this.snapshot?.actors.find((a) => a.key === key);
    if (!actor) return;
    this.detailTaskId = null;
    this.detailSignature = null;
    this.renderActor(actor);
    if (!this.details.open) this.details.showModal();
  }
  currentTasks(a) {
    // Closed/deferred/cancelled cards never belong in the active list or the hotbar bubbles.
    const active = (a?.activeTasks || []).filter(task => !isClosedTask(task));
    if (
      a?.task &&
      !isClosedTask(a.task) &&
      !active.some((task) => task.id === a.task.id) &&
      a.task.mode && a.task.mode !== 'work' &&
      !['idle', 'tired', 'unknown'].includes(a.task.mode)
    ) {
      active.unshift(a.task);
    }
    return active;
  }
  openActor(key) {
    const actor = this.snapshot?.actors.find((a) => a.key === key);
    const active = this.currentTasks(actor);
    if (active.length === 1 && active[0].card) return this.openNote(active[0].card);
    this.showActor(key);
  }
  renderRealtime(panel, a, t) {
    const table = this.table;
    const rows = [];
    const pulse = t ? pulseLabel(t, this.lang) : actorPulse(a, this.lang);
    if (pulse) rows.push(['ad-pulse', pulse]);
    const lights = remoteLights(a);
    if (lights.length) rows.push(['ad-remote-lights', lights]);
    if (!rows.length) return;
    const wrap = node(panel, 'div', 'ad-realtime');
    for (const [cls, value] of rows) {
      if (cls === 'ad-remote-lights') {
        const lampRow = node(wrap, 'div', 'ad-remote-row');
        node(lampRow, 'span', 'ad-realtime-label', table.remoteCompute);
        for (const light of value) {
          const lamp = node(lampRow, 'span', 'ad-remote-lamp', light.id);
          lamp.dataset.state = light.state || 'stale';
          lamp.title = (table.remoteLights[light.state] || table.remoteUnknown) + ' · ' + light.id;
          lamp.setAttribute('aria-label', lamp.title);
        }
        continue;
      }
      const line = node(wrap, 'div', cls, value);
      if (cls === 'ad-pulse') line.dataset.field = table.pulse;
    }
  }
  renderActor(a, showLog = false) {
    const table = this.table;
    const active = this.currentTasks(a);
    const id = active.some((task) => task.id === this.detailTaskId) ? this.detailTaskId : active[0]?.id;
    const t = (id ? active.find((task) => task.id === id) || (a.tasks || []).find((task) => task.id === id) : null) || null;
    const signature = JSON.stringify([a, t?.id]);
    if (signature === this.detailSignature && !showLog) return;
    const sameActor = this.selected === a.key;
    const sameTask = sameActor && this.renderedTaskId === t?.id;
    const showActive = active.length >= 2;
    const hasLogArea = Boolean(t?.log);
    const keepLog = hasLogArea && sameTask && this.logArea && this.logFile === t.log;
    const openLog = showLog || (sameTask && this.logArea?.open);
    if (!keepLog) this.stopLog();
    this.detailSignature = signature;
    this.selected = a.key;
    this.detailAgent = a.agent;
    this.renderedTaskId = t?.id;
    const d = this.details;
    const scrollTop = sameActor ? d.scrollTop : 0;
    const taskScrollTop = sameActor ? d.querySelector('.ad-task-list')?.scrollTop : 0;
    const focused = sameActor ? d.ownerDocument.activeElement?.dataset.detailControl : null;
    d.replaceChildren();
    const panel = node(d, 'div', 'ad-panel');
    const head = node(panel, 'div', 'ad-panel-head');
    head.append(this.plugin.art.portrait(d.ownerDocument, this.plugin.atlas, a));
    const names = node(head, 'div', 'ad-names');
    node(names, 'h3', '', a.name);
    const badges = node(names, 'div', 'ad-badges');
    const parallel = a.workload?.parallel ?? 0;
    node(badges, 'span', 'ad-badge', a.label + (parallel >= 2 ? format(table.parallel, { n: parallel }) : '')).dataset.mode = a.mode;
    const pending = active.filter(task => task.attention === 'review').length;
    const issues = (a.workload?.attention ?? 0) - pending;
    if (pending) node(badges, 'span', 'ad-badge', format(table.pendingReview, { n: pending })).dataset.mode = 'review';
    if (issues) node(badges, 'span', 'ad-badge', format(table.needsAttention, { n: issues })).dataset.mode = 'needs';
    const close = button(head, 'ad-icon ad-close', '', () => d.close());
    close.dataset.detailControl = 'close';
    setIcon(close, 'x');
    close.title = table.close;
    close.setAttribute('aria-label', table.close);

    const q = a.quota;
    const meterRows = quotaWindowDetails(q, this.lang);
    if (meterRows.length) {
      const hero = node(panel, 'section', 'ad-quota-hero');
      hero.dataset.state = q.state;
      const head = node(hero, 'div', 'ad-quota-hero-head');
      node(head, 'span', 'ad-quota-hero-title', table.accountQuota);
      const refresh = button(head, 'ad-icon ad-refresh-btn', table.refresh, () =>
        this.plugin.worker?.postMessage({ type: 'refreshSnapshot' }));
      refresh.dataset.detailControl = 'refresh';
      const meters = node(hero, 'div', 'ad-quota-meters');
      for (const [label, value, percent] of meterRows) {
        const row = node(meters, 'div', 'ad-meter-item');
        row.dataset.field = label;
        row.dataset.value = value;
        const top = node(row, 'div', 'ad-meter-top');
        node(top, 'span', 'ad-meter-label', label);
        node(top, 'strong', 'ad-meter-val', value);
        const fill = node(node(row, 'div', 'ad-meter-track'), 'div', 'ad-meter-fill');
        fill.dataset.tone = percent == null ? 'unknown' : percent <= q.threshold ? 'low' : percent <= 25 ? 'warn' : 'ok';
        fill.style.width = (percent ?? 0) + '%';
      }
      node(hero, 'div', 'ad-quota-sub', table.observed + clockTime(q.observed, this.lang));
    }
    this.renderRealtime(panel, a, t);
    if (showActive) {
      const section = node(panel, 'section', 'ad-task-section');
      node(section, 'h4', '', table.activeTasks + ' · ' + parallel);
      const rows = node(section, 'ul', 'ad-task-list');
      for (const task of active) {
        const row = node(rows, 'li', 'ad-task-row');
        row.dataset.taskId = task.id;
        const selected = task.id === t?.id;
        row.dataset.selected = String(selected);
        renderTaskLabel(row, 'div', 'ad-task-name', task);
        const meta = node(row, 'div', 'ad-badges ad-task-meta');
        node(meta, 'span', '', table.roles[task.role]);
        const [text, tone] = task.status === 'needs' ? needsBadge(task, this.lang) : taskBadge(task.status, this.lang);
        node(meta, 'span', 'ad-badge', text).dataset.mode = tone;
        if (task.attention === 'needs' && task.status !== 'needs') {
          const [text, tone] = needsBadge(task, this.lang);
          node(meta, 'span', 'ad-badge', text).dataset.mode = tone;
        }
        node(meta, 'span', '', task.sender ? table.sender + ' · ' + task.sender : table.sender + ' · ' + table.notRecorded);
        const taskPulse = pulseLabel(task, this.lang);
        if (taskPulse) {
          const pulseEl = node(row, 'div', 'ad-task-pulse', taskPulse);
          pulseEl.dataset.field = table.pulse;
        }
        if (task.role === 'executor' && task.model)
          node(row, 'div', 'ad-task-model', table.model + ' ' + task.model);
        const actions = node(row, 'div', 'ad-links');
        const action = task.log ? table.switchLog : (this.lang === 'en' ? 'Details' : '查看详情');
        const select = button(actions, 'ad-link', action, () => {
          this.detailTaskId = task.id;
          this.renderActor(a, Boolean(task.log));
        });
        select.setAttribute('aria-pressed', String(selected));
        select.dataset.detailControl = 'log:' + task.id;
        const open = button(actions, 'ad-link', table.openCard, () => this.openNote(task.card));
        open.disabled = !task.card;
        open.dataset.detailControl = 'card:' + task.id;
      }
      rows.scrollTop = taskScrollTop || 0;
    }
    if (t) renderTaskLabel(panel, 'h4', 'ad-task-title', t);
    else node(panel, 'p', 'ad-task-empty', a.localWork ? table.emptyLocal : table.emptyIdle);
    const fieldRows = [];
    if (t) {
      fieldRows.push([
        table.taskSource,
        t.source === 'python' ? table.sourcePython : t.source === 'database' ? table.sourceDatabase : table.sourceCheckpoint
      ]);
      fieldRows.push([table.sender, t.sender ? format(table.senderBy, { name: t.sender }) : table.notRecorded]);
      if (t.model) fieldRows.push([table.model, t.model]);
      if (t.round) fieldRows.push([table.round, format(table.roundN, { n: t.round })]);
      fieldRows.push([table.execState, table.states[t.state] || t.state, t.mode || 'idle']);
      if (t.state !== 'async') fieldRows.push([
        table.review,
        table.reviews[t.review] || table.notRecorded,
        { pending: 'review', failed: 'needs', passed: 'passed' }[t.review] || 'idle'
      ]);
      fieldRows.push([table.recentUpdate, clockTime(t.updated, this.lang)]);
    }
    if (a.agent === 'gemini' && a.activity) {
      fieldRows.push([table.localRecord, activityLabel(a.activity, this.lang)]);
    }
    if (fieldRows.length) {
      const list = node(panel, 'dl', 'ad-fields');
      for (const [label, value, tone] of fieldRows) {
        node(list, 'dt', '', label);
        const dd = node(list, 'dd', '');
        if (tone) node(dd, 'span', 'ad-badge', value || table.notRecorded).dataset.mode = tone;
        else dd.textContent = value || table.notRecorded;
      }
    }
    const links = node(panel, 'div', 'ad-links');
    if (t?.card) {
      if (!showActive || !active.some(task => task.id === t.id))
        button(links,'ad-link',table.openTaskCard,() => this.openNote(t.card));
      if (t.interactionAnchor || t.transcript)
        button(links,'ad-link',table.progress,() => this.openNote(t.interactionAnchor ? t.card : t.transcript,t.interactionAnchor));
    }
    if (hasLogArea) {
      if (keepLog) panel.append(this.logArea);
      else {
        this.logFile = t.log;
        this.logArea = node(panel, 'details', 'ad-log');
        node(this.logArea, 'summary', '', table.liveOutput).dataset.detailControl = 'output';
        this.output = node(this.logArea, 'pre', 'ad-output', t.log ? table.waitingOutput : table.noOutput);
        this.logArea.ontoggle = () => {
          if (this.logArea?.open && this.details.open) this.startLog();
          else this.endTail();
        };
      }
      this.logArea.open = !!openLog;
      if (openLog) this.startLog();
    }
    if (focused) [...d.querySelectorAll('[data-detail-control]')]
      .find(control => control.dataset.detailControl === focused)?.focus({ preventScroll: true });
    d.scrollTop = scrollTop;
  }
  startLog() {
    if (this.tailToken || !this.logFile) return;
    this.logText = '';
    this.tailToken = this.plugin.tail(this.logFile, (chunk) => {
      if (chunk.message) {
        this.output.textContent = chunk.message;
        return;
      }
      if (chunk.reset) this.logText = '';
      this.logText += chunk.text;
      const bytes = Buffer.from(this.logText, 'utf8');
      if (bytes.length > 65536) {
        let i = bytes.length - 65536;
        while ((bytes[i] & 0xc0) === 0x80) i++;
        this.logText = bytes.subarray(i).toString('utf8');
      }
      const stick = this.output.scrollHeight - this.output.clientHeight - this.output.scrollTop < 26;
      this.output.textContent =
        this.logText.split(/\r?\n/).map(line => this.plugin.art.logLine(line, this.lang)).join('\n') ||
        this.table.waitingOutput;
      if (stick) this.output.scrollTop = this.output.scrollHeight;
    });
  }
  endTail() {
    if (this.tailToken) this.plugin.endTail(this.tailToken);
    this.tailToken = 0;
  }
  stopLog() {
    this.endTail();
    if (this.logArea) this.logArea.ontoggle = null;
    this.logArea = null;
    this.logFile = null;
    this.logText = '';
  }
  async openNote(file, anchor) {
    const target = this.app.vault.getAbstractFileByPath(file);
    if (!(target instanceof TFile)) {
      new Notice(this.table.noteMoved);
      return;
    }
    this.details.close();
    if (this.zoom.open) {
      this.openingNote = true;
      this.zoom.close();
    }
    const ws = this.app.workspace;
    let leaf = this.plugin.rootDocuments().find((l) => l.getViewState().state?.file === file);
    if (!leaf) {
      const home = this.plugin.documentLeaf();
      if (home) ws.setActiveLeaf(home, { focus: false });
      leaf = ws.getLeaf('tab');

    }
    if (anchor) await leaf.openLinkText(file + anchor, file, {active:true});
    else await leaf.openFile(target, {active:true, eState:{scroll:0}});
    await ws.revealLeaf(leaf);
  }
  zoomLabel() {
    const table = this.table;
    const open = this.zoom?.open;
    const label = open ? table.zoomOut : table.zoomIn;
    this.zoomButton.replaceChildren();
    setIcon(this.zoomButton, open ? 'minimize-2' : 'maximize-2');
    node(this.zoomButton, 'span', '', open ? table.restore : table.zoom);
    this.zoomButton.setAttribute('aria-label', label);
    this.zoomButton.title = label;
  }
  toggleZoom() {
    if (this.zoom.open) this.zoom.close();
    else {
      this.zoom.append(this.layout);
      this.zoom.showModal();
    }
    this.zoomLabel();
  }
  async onClose() {
    this.stopLog();
    this.release?.();
    this.release = null;
    this.scene?.close();
    this.scene = null;
    if (this.details) {
      this.details.onclose = null;
      this.details.onclick = null;
      if (this.details.open) this.details.close();
    }
    if (this.zoom) {
      this.zoom.onclose = null;
      if (this.zoom.open) this.zoom.close();
    }
    this.contentEl.onkeydown = null;
    this.contentEl.replaceChildren();
    this.contentEl.classList.remove('ad-office');
    this.containerEl.classList.remove('ad-office-host');
  }
}
module.exports = class DeckOffice extends Plugin {
  async onload() {
    if (!(this.app.vault.adapter instanceof FileSystemAdapter)) return;
    const root = this.app.vault.adapter.getBasePath();
    this.dir = path.resolve(
      root,
      this.manifest.dir || path.join(this.app.vault.configDir, 'plugins', this.manifest.id)
    );
    const localRequire = require('node:module').createRequire(path.join(this.dir, 'main.js'));
    this.cardActions = localRequire('./card-actions.cjs');
    this.selfWriteGuard = this.cardActions.createSelfWriteGuard(1500);
    this.art = localRequire('./office-canvas.js');
    const { lifecycle } = localRequire('../../../.agentdeck/lifecycle.cjs');
    const { createWorkbenchChild, writeClipboard, directoryModel, renderDirectory } = localRequire('./workbench.js');
    this.telemetry = localRequire('./telemetry-view.js');
    const WorkbenchChild = createWorkbenchChild(MarkdownRenderChild, setIcon, Notice);
    const TelemetryView = this.telemetry.createTelemetryView(ItemView, Menu);
    this.graphLayout = localRequire('./graph-layout.js');
    this.graphViewMod = localRequire('./graph-view.js');
    this.GraphViewClass = this.graphViewMod.createGraphViewClass({
      ItemView,
      TFile,
      Notice,
      setIcon,
      layoutEngine: this.graphLayout
    });
    const localGraph = localRequire('./local-graph-view.js');
    const LocalGraphView = localGraph.createLocalGraphViewClass({ ItemView, TFile, setIcon, Notice, layoutEngine: this.graphLayout });
    this.UI = UI;
    try {
      this.atlas = this.art.loadAtlas(window, fs.readFileSync(path.join(this.dir, 'assets', 'actors.png')));
      this.atlas.ready.catch(() => new Notice(ui(this.lang).atlasError));
    } catch (e) {
      console.warn('[Agent 办公室]', e.message);
    }
    this.root = root;
    this.workbenchLinks = [
      ['map', '.agentdeck/state/context/MAP.md'],
      ['workflow', '.agentdeck/AGENTDECK-WORKFLOW.md'],
    ].flatMap(([key, relative]) => {
      const target = path.join(root, relative);
      return fs.existsSync(target) ? [{ key, href: pathToFileURL(target).href }] : [];
    });
    this.lang = detectVaultLang(root);
    if (this.lang === 'zh' && fs.statSync(path.join(root, 'Other Tasks'), { throwIfNoEntry: false })?.isDirectory()) {
      this.inboxTitle = 'Other Tasks';
    }
    this.directoryRefreshers = new Set();
    this.listeners = new Set();
    this.workers = new Set();
    this.tailSeq = 0;
    // Desktop Obsidian enables Node in Chromium dedicated workers. Its renderer's
    // V8 platform does not implement node:worker_threads.Worker.
    this.workerURL = URL.createObjectURL(
      new Blob(
        [
          "self.onmessage=({data})=>{try{require('node:module').createRequire(data.modulePath)(data.modulePath).serveReader(self,data.root)}catch(e){self.postMessage({type:'error',message:e.message})}}"
        ],
        { type: 'text/javascript' }
      )
    );
    this.settings = (await this.loadData()) || {};
    this.dead = false;
    this.hadView = false;
    for (const type of [this.telemetry.TYPE, ...this.telemetry.LEGACY_TYPES]) {
      this.registerView(type, (leaf) => new TelemetryView(leaf, this, type));
    }
    // Match graph project order independently of workbench activity sorting.
    let colors;
    this.projectColors = () => {
      if (colors) return colors;
      const projects = new Map();
      for (const note of this.app.vault.getMarkdownFiles()) {
        const match = note.path.match(/^((?:项目|Projects)\/([^/]+))\//);
        if (!match) continue;
        const [, folderPath, name] = match;
        if (!projects.has(name)) projects.set(name, { name, folderPath });
        const meta = this.app.metadataCache.getFileCache(note)?.frontmatter;
        if (this.graphLayout.classifyNode({path:note.path, frontmatter:meta}) === 'project_hub' && meta?.graph_color) {
          projects.get(name).graphColor = meta.graph_color;
        }
      }
      const ordered = [...projects.values()].sort((a, b) =>
        a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.name.localeCompare(b.name, 'en'));
      colors = this.graphLayout.resolveProjectColorMap(ordered, this.readGraphPreset()).projects;
      return colors;
    };
    if (this.app.metadataCache?.on) this.registerEvent(this.app.metadataCache.on('changed', note => {
      if (this.selfWriteGuard?.isSuppressed(note?.path)) return;
      const frontmatter = this.app.metadataCache.getFileCache(note)?.frontmatter;
      if (this.graphLayout.classifyNode({path:note.path, frontmatter}) === 'project_hub') colors = null;
    }));
    let codeIndex;
    const knownCodes = () => {
      if (!codeIndex) {
        codeIndex = new Set();
        for (const note of this.app.vault.getMarkdownFiles()) {
          const id = note.basename.match(/^([a-z][a-z0-9]*-[a-z0-9.]+)(?:_|$)/i)?.[1];
          if (id) codeIndex.add(id.toLowerCase());
        }
      }
      return codeIndex;
    };
    if (this.app.vault.on) for (const event of ['create', 'rename', 'delete']) {
      this.registerEvent(this.app.vault.on(event, () => { codeIndex = null; colors = null; }));
    }
    // Decorate only rendered card text. Keep the link title navigable and the source intact.
    this.registerMarkdownPostProcessor?.((el, ctx) => {
      const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
      const fm = file && this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm?.task_id && !['project_hub', 'sub_hub'].includes(fm?.ad_type)) return;
      if (!el.querySelectorAll || !el.ownerDocument?.createTreeWalker) return;
      const en = this.lang === 'en';
      const linkCard = (line, note, title) => {
        const a = node(line, 'a', 'internal-link', title);
        a.dataset.href = note.path;
        a.href = note.path;
        a.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          this.app.workspace.openLinkText(note.path, file.path, e.ctrlKey || e.metaKey);
        });
      };
      // Obsidian virtualizes sections. Keep old checkpoints in the source and
      // reveal them on demand without moving nodes between rendered sections.
      if (fm.task_id) {
        const viewHost = el.closest?.('.ad-card');
        const state = lifecycle({status:fm.status, reviewStatus:fm.review_status,
          needsDecision:[true, 'true'].includes(fm.needs_decision)});
        for (const status of el.querySelectorAll('.callout[data-callout="ad-status"]')) {
          status.dataset.reason = state.delivered ? 'delivered' : state.reason || state.status;
        }
        const sourceText = ctx.getSectionInfo?.(el)?.text || '';
        if (viewHost && (en || /^#\s+Task Overview\b/m.test(sourceText))) {
          viewHost.classList.add('ad-card-en');
        }
        for (const trace of el.querySelectorAll('.callout[data-callout="ad-trace"]')) {
          const title = trace.querySelector('.callout-title-inner')?.textContent?.trim();
          if (title === '交接前记录' || title === 'Previous checkpoint') trace.classList.add('ad-legacy-snapshot');
        }
        for (const heading of el.querySelectorAll('h2')) {
          if (/^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)?$/.test(heading.textContent.trim())) heading.classList.add('ad-event-time');
        }
        for (const heading of el.querySelectorAll('h1')) {
          if (!/^(进展与执行记录|Progress and Execution History)$/.test(heading.textContent.trim())) continue;
          if (heading.nextElementSibling?.classList.contains('ad-snapshot-toggle')) continue;
          if (!/^> \[!ad-trace\]- (交接前记录|Previous checkpoint)\s*$/m.test(sourceText)) continue;
          const toggle = el.ownerDocument.createElement('button');
          toggle.className = 'ad-snapshot-toggle';
          const refresh = () => {
            const shown = this.visibleSnapshots?.has(ctx.sourcePath);
            toggle.textContent = en ? (shown ? 'Hide previous checkpoints' : 'Show previous checkpoints')
              : (shown ? '隐藏旧版交接快照' : '查看旧版交接快照');
            toggle.setAttribute('aria-expanded', String(!!shown));
          };
          toggle.addEventListener('click', () => {
            const paths = this.visibleSnapshots ??= new Set();
            if (paths.has(ctx.sourcePath)) paths.delete(ctx.sourcePath);
            else paths.add(ctx.sourcePath);
            for (const box of el.ownerDocument.querySelectorAll('.ad-snapshot-section')) {
              if (box.dataset.adSource === ctx.sourcePath) box.classList.toggle('ad-hide-snapshots', paths.has(ctx.sourcePath) === false);
            }
            refresh();
          });
          heading.after(toggle);
          refresh();
        }
        if (el.querySelector('.ad-legacy-snapshot') && ctx.getSectionInfo?.(el)?.text?.includes('# ' + (en ? 'Progress and Execution History' : '进展与执行记录'))) {
          el.classList.add('ad-snapshot-section');
          el.dataset.adSource = ctx.sourcePath;
          el.classList.toggle('ad-hide-snapshots', !this.visibleSnapshots?.has(ctx.sourcePath));
        }
      }
      const metaBar = el.querySelector('.ad-meta');
      if (metaBar && fm.task_id && !['project_hub','sub_hub'].includes(fm.ad_type) && !metaBar.getAttribute('data-status') && typeof fm.status === 'string') {
        metaBar.setAttribute('data-status', fm.status.trim().toLowerCase());
      }
      if (metaBar && fm.task_id && !['project_hub','sub_hub'].includes(fm.ad_type) && !metaBar.querySelector('.ad-status-control')) {
        this.mountCardStatusControl(metaBar, file, 'task', fm.status);
      }
      if (metaBar && fm.task_id && !['project_hub','sub_hub'].includes(fm.ad_type) && !el.querySelector('.ad-card-nav')) {
        const index = new Map();
        const related = new Map();
        const entries = [];
        const register = note => {
          const data = this.app.metadataCache.getFileCache(note)?.frontmatter;
          if (!data?.code && data?.ad_type !== 'project_hub') return;
          if (data.status === 'cancelled' && !this.settings.showCancelledTasks) return;
          const entry = { note, data };
          entries.push(entry);
          for (const key of [data.code, data.task_id, note.path, note.basename, ...[data.aliases].flat()]) if (key) index.set(key, entry);
        };
        for (const note of file.parent?.children || []) if (note.extension === 'md') register(note);
        const add = (entry, label) => {
          if (entry && entry.note !== file && !related.has(entry)) related.set(entry, label);
        };
        const resolve = key => {
          if (typeof key !== 'string') return;
          const path = key.replace(/^!?\[\[/, '').split(/[|#\]]/)[0].replace(/\.md$/, '');
          return index.get(path) || index.get(path + '.md');
        };
        const project = entries.find(e => e.data.ad_type === 'project_hub' && e.data.project === fm.project);
        const parents = [];
        let parent = resolve(fm.parent);
        while (parent && parent !== project && parent.note !== file && !parents.includes(parent)) {
          parents.unshift(parent);
          parent = resolve(parent.data.parent);
        }
        const siblings = [];
        for (const [field, label, inverse] of [
          ['depends_on', en ? 'Depends on' : '依赖', en ? 'Required by' : '被依赖'],
          ['derived_from', en ? 'Derived from' : '派生自', en ? 'Derived task' : '派生任务'],
          ['related', en ? 'Related' : '关联', en ? 'Related' : '关联'],
        ]) {
          for (const key of [fm[field]].flat()) add(resolve(key), label);
          for (const entry of entries) if ([entry.data[field]].flat().some(k => resolve(k)?.note === file)) add(entry, inverse);
        }
        for (const entry of entries) {
          if (resolve(entry.data.parent)?.note === file) add(entry, en ? 'Child' : '子任务');
          if (entry.note !== file && fm.parent && entry.data.parent === fm.parent && !related.has(entry)) siblings.push(entry);
        }
        const titleOf = ({data, note}) => (data.title || note.basename).replace(/^[a-z]+\.[\d.]+\s+/i, '');
        if (project || parents.length || related.size || siblings.length) {
          const nav = el.ownerDocument.createElement('nav');
          nav.className = 'ad-card-nav';
          metaBar.after(nav);
          if (project || parents.length) {
            const path = node(nav, 'div', 'ad-card-path');
            node(path, 'span', 'ad-directory-label', en ? 'Hierarchy' : '所属路径');
            if (project) linkCard(path, project.note, project.data.project || project.note.basename);
            for (const entry of parents) {
              node(path, 'span', 'ad-directory-label', '›');
              node(path, 'span', 'ad-code', entry.data.code);
              linkCard(path, entry.note, titleOf(entry));
            }
          }
          const row = (host, entry, label) => {
            const line = node(host, 'div', 'ad-directory-line');
            const kind = row.coordinator && row.group === 'deferred' ? (en ? 'Hub' : '统筹') : label;
            const badge = node(line, 'span', 'ad-directory-label', kind);
            if (row.retained) badge.title = en ? 'Kept visible for planning' : '已设为常驻统筹';
            node(line, 'span', 'ad-code', entry.data.code);
            linkCard(line, entry.note, titleOf(entry));
          };
          for (const [entry, label] of related) row(nav, entry, label);
          if (siblings.length) {
            const more = node(nav, 'details', '');
            node(more, 'summary', '', (en ? 'Other siblings' : '其他同级任务') + ' · ' + siblings.length);
            for (const entry of siblings.sort((a,b) => a.data.code.localeCompare(b.data.code, undefined, {numeric:true}))) {
              row(more, entry, entry.data.ad_type === 'sub_hub' ? (en ? 'Hub' : '统筹') : (en ? 'Task' : '执行'));
            }
          }
        }
      }
      // Suppress only the generated single-parent line already covered by the path.
      for (const para of el.querySelectorAll('p')) {
        const anchor = para.querySelector('a.internal-link');
        if (fm.task_id && !fm.ad_type && fm.parent && anchor &&
            para.childNodes.length === 3 && para.firstElementChild?.textContent === '关联脉络' &&
            para.childNodes[1].textContent.trim() === '：父任务' &&
            anchor.dataset.href?.startsWith(fm.parent + '_') &&
            this.app.metadataCache.getFirstLinkpathDest(anchor.dataset.href, file.path)) para.classList.add('ad-parent-repeat');
      }
      for (const list of el.querySelectorAll('ul')) {
        if (!fm.task_id || !fm.parent || fm.ad_type || !list.firstElementChild) continue;
        const items = [...list.children];
        if (items[0].querySelector('strong')?.textContent !== '父任务') continue;
        const fields = { '父任务': 'parent', '延续': 'derived_from', '依赖': 'depends_on', '关联': 'related' };
        const covered = items.every(item => {
          const field = fields[item.querySelector('strong')?.textContent];
          const links = item.querySelectorAll('a.internal-link');
          if (!field || links.length !== 1 || !item.textContent.trim().endsWith(links[0].textContent)) return false;
          const href = links[0].dataset.href;
          const dest = href && this.app.metadataCache.getFirstLinkpathDest(href, file.path);
          if (!dest || dest.parent !== file.parent) return false;
          const data = this.app.metadataCache.getFileCache(dest)?.frontmatter;
          if (!data?.code || data.status === 'cancelled') return false;
          return [fm[field]].flat().some(ref => ref === data.code || ref === '[[' + href + ']]');
        });
        if (covered) list.classList.add('ad-parent-repeat');
      }
      if (['project_hub','sub_hub'].includes(fm.ad_type)) {
        const hubType = fm.ad_type === 'project_hub' ? 'project' : 'coordinator';
        const color = this.projectColors()[fm.project || file.parent?.name];
        for (const target of [el, el.closest?.('.ad-project-hub')]) {
          if (!target) continue;
          target.dataset.hubType = hubType;
          if (color) target.style.setProperty('--ad-project-color', color);
          else target.style.removeProperty('--ad-project-color');
        }
        if (fm.ad_type === 'sub_hub') {
          const headerEl = el.querySelector('.ad-header');
          if (headerEl && !headerEl.querySelector('.ad-status-control')) {
            this.mountCardStatusControl(headerEl, file, 'sub_hub', fm.status);
          }
        }
        // Keep the generated Markdown intact as a fallback until the live view is mounted.
        const heading = el.querySelector('h2[data-heading="直属目录"], h2[data-heading="Direct Children"]');
        if (el.querySelector('li .ad-hub-role') && !heading) el.classList.add('ad-directory-source');
        if (heading && !el.querySelector('.ad-live-directory')) {
          const root = node(el, 'div', 'ad-live-directory');
          const child = new MarkdownRenderChild(root);
          const labels = en
            ? {active:'Active', archived:'Archived', open:'Ready', in_progress:'Running', async:'External',
              attention:'Needs you', deferred:'Deferred', history:'History', cancelled:'Cancelled'}
            : {active:'活跃', archived:'已归档', open:'待开始', in_progress:'进行中', async:'外部运行',
              attention:'待我处理', deferred:'暂缓', history:'历史', cancelled:'已取消'};
          const expandedByFile = this.directoryExpanded ??= new Map();
          const expanded = expandedByFile.get(file.path) ?? new Set();
          expandedByFile.set(file.path, expanded);
          const openLink = (path, event) => this.app.workspace.openLinkText(path, file.path,
            event?.ctrlKey || event?.metaKey);
          let signature, lastState;
          const refresh = () => {
            if (!file.parent) return;
            const notes = [];
            for (const note of file.parent.children) {
              if (note.extension !== 'md') continue;
              const meta = this.app.metadataCache.getFileCache(note)?.frontmatter;
              if (meta?.code) notes.push({note, meta});
            }
            const model = directoryModel(fm, notes, lastState, this.settings.showCancelledTasks, this.settings.retainedCoordinators);
            const next = JSON.stringify(model);
            if (next === signature) return;
            signature = next;
            renderDirectory(root, model, {expanded, en, labels, openLink});
          };
          child.onload = () => {
            let timer;
            const schedule = note => {
              if (note && (note.parent !== file.parent || this.selfWriteGuard?.isSuppressed(note.path))) return;
              clearTimeout(timer);
              timer = setTimeout(refresh, 80);
            };
            child.register(() => clearTimeout(timer));
            child.registerEvent(this.app.metadataCache.on('changed', schedule));
            child.registerEvent(this.app.metadataCache.on('resolved', () => schedule()));
            child.registerEvent(this.app.vault.on('delete', () => schedule()));
            child.registerEvent(this.app.vault.on('rename', () => schedule()));
            this.directoryRefreshers.add(refresh);
            child.register(() => this.directoryRefreshers.delete(refresh));
            refresh();
            let input;
            child.register(this.subscribe(({workbench}) => {
              if (!workbench || !file.parent) return;
              lastState = workbench;
              const next = JSON.stringify(['current','deferred','history'].map(k =>
                (workbench[k] || []).filter(t => t.file?.startsWith(file.parent.path + '/'))
                  .map(t => [t.file, t.group, t.status, t.reason, t.review, t.title])));
              if (input === next) return;
              input = next;
              refresh();
            }));
          };
          ctx.addChild(child);
        }
      }
      const prefix = fm.ad_type === 'sub_hub' && String(fm.code || '').match(/^([a-z][a-z0-9]*-[a-z0-9]+)\./i)?.[1];
      const walker = el.ownerDocument.createTreeWalker(el, 4);
      const nodes = [];
      while (walker.nextNode()) {
        const text = walker.currentNode;
        if (!text.parentElement?.closest('.ad-code, .ad-live-directory, .ad-workbench, pre, button, textarea, script, style, .math, [data-ad-copy]') &&
            /(?:[a-z0-9]-[a-z0-9]|\d\.\d)/i.test(text.data)) nodes.push(text);
      }
      for (const text of nodes) {
        const pattern = /(?<![\w.-])(?:[a-z][a-z0-9]*-[a-z0-9]+(?:\.[a-z0-9]+)*|\d+(?:\.\d+)+)(?![a-z0-9-])/gi;
        const doc = text.ownerDocument;
        const fragment = doc.createDocumentFragment();
        let start = 0;
        for (const match of text.data.matchAll(pattern)) {
          const code = match[0];
          const short = /^\d/.test(code);
          if (short && (!prefix || text.parentElement.closest('a,code'))) continue;
          const full = short ? prefix + '.' + code : code;
          if (!knownCodes().has(full.toLowerCase())) continue;
          fragment.append(text.data.slice(start, match.index));
          const chip = doc.createElement('span');
          chip.className = 'ad-code';
          chip.textContent = code;
          chip.dataset.adCopy = full;
          fragment.append(chip);
          start = match.index + code.length;
        }
        if (start) {
          fragment.append(text.data.slice(start));
          text.replaceWith(fragment);
        }
      }
      for (const chip of el.querySelectorAll('.ad-code')) {
        chip.tabIndex = 0;
        chip.setAttribute('role', 'button');
        chip.title = (this.lang === 'en' ? 'Copy ' : '复制 ') + (chip.dataset.adCopy || chip.textContent);
      }
    });
    const copyCode = async event => {
      if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return;
      const chip = event.target?.closest?.('.ad-code');
      if (!chip?.closest('.ad-card, .ad-project-hub, .ad-office') || chip.closest('.ad-workbench')) return;
      const code = chip.dataset.adCopy || chip.textContent.trim();
      if (!code || (chip.closest('a') && (event.metaKey || event.ctrlKey))) return;
      event.preventDefault();
      event.stopPropagation();
      const ok = await writeClipboard(chip.ownerDocument, code);
      new Notice(ok ? (this.lang === 'en' ? 'Copied ' : '已复制 ') + code : ui(this.lang).localGraph.copyFailed, 1100);
    };
    if (typeof document !== 'undefined') for (const type of ['click', 'keydown']) this.registerDomEvent(document, type, copyCode, true);
    this.registerMarkdownCodeBlockProcessor('ad-workbench', (_source, el, context) => {
      context.addChild(new WorkbenchChild(el, this, context.sourcePath));
    });
    this.registerView(AGENTDECK_GRAPH_TYPE, (leaf) => new this.GraphViewClass(leaf, this));
    this.registerView(localGraph.AGENTDECK_LOCAL_GRAPH_TYPE, (leaf) => new LocalGraphView(leaf, this));
    this.registerView(TYPE, (leaf) => new OfficeView(leaf, this));
    this.installHistoryCommands();
    if (typeof document !== 'undefined') this.installHistoryFilter();
    this.addCommand({ id: 'open-office', name: ui(this.lang).openOffice, callback: () => this.open() });
    this.addCommand({ id: 'open-agentdeck-graph', name: ui(this.lang).openGraph, callback: () => this.openAgentDeckGraph() });
    this.addCommand({
      id: 'open-agentdeck-local-graph', name: ui(this.lang).localGraph.command,
      callback: () => this.openLocalGraph(localGraph.AGENTDECK_LOCAL_GRAPH_TYPE)
    });
    this.addCommand({ id: 'open-telemetry', name: (this.telemetry.COPY[this.lang] || this.telemetry.COPY.zh).open,
      callback: () => this.openTelemetry(true) });
    this.addCommand({
      id: 'zoom-office',
      name: ui(this.lang).zoomOfficeCommand,
      callback: async () => {
        const l = await this.open();
        l?.view?.toggleZoom?.();
      }
    });
    this.addCommand({ id: 'restore-layout', name: ui(this.lang).restoreLayout, callback: () => this.open({ restore:true }) });
    this.addCommand({
      id: 'change-card-status',
      name: ui(this.lang).changeStatusCommand,
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        const fm = file && this.app.metadataCache.getFileCache(file)?.frontmatter;
        const adType = fm?.ad_type === 'sub_hub' ? 'sub_hub' : (fm?.task_id && !['project_hub', 'sub_hub'].includes(fm?.ad_type) ? 'task' : '');
        if (!adType) return false;
        if (!checking) this.openCardStatusPicker(file, adType, fm?.status);
        return true;
      }
    });
    this.registerDomEvent(window, 'beforeunload', () => {
      this.quitting = true;
    });
    this.registerEvent(this.app.workspace.on('layout-change', () => this.layoutChanged()));
    this.registerEvent(this.app.workspace.on('file-open', () => this.scheduleNativeGraphSync(180)));
    this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
      this.scheduleNativeGraphSync(180);
      const file = leaf?.view?.file;
      if (file instanceof TFile && file.extension === 'md') {
        for (const local of this.app.workspace.getLeavesOfType(localGraph.AGENTDECK_LOCAL_GRAPH_TYPE)) {
          local.view.setSource?.(file);
        }
      }
    }));
    this.registerStatusBadgeObserver();
    this.app.workspace.onLayoutReady(async () => {
      if (!this.dead) filterSwitcher(this);
      if (!this.dead) this.syncStatusBadgeAttributes();
      if (!this.dead) this.scheduleNativeGraphSync(150);
      if (this.dead) return;
      const existingOffice = this.leaves();
      const existingTelemetry = [this.telemetry.TYPE, ...this.telemetry.LEGACY_TYPES]
        .some((type) => this.app.workspace.getLeavesOfType(type).length);
      let settingsChanged = false;
      if (existingOffice.length) {
        this.hadView = true;
        if (!this.settings.officeInitialized) {
          this.settings.officeInitialized = true;
          settingsChanged = true;
        }
      }
      if (existingTelemetry && !this.settings.telemetryInitialized) {
        this.settings.telemetryInitialized = true;
        settingsChanged = true;
      }
      if (settingsChanged) await this.saveData(this.settings);
      if (!this.settings.officeInitialized && !this.settings.manuallyClosed && !existingOffice.length) {
        await this.open({ restore: true, reveal: false });
      }
      if (existingTelemetry) {
        await this.openTelemetry(false);
      }
    });
  }
  syncStatusBadgeAttributes() {
    if (typeof document === 'undefined') return;
    const prefixMap = [
      ['▲', 'blocked'],
      ['●', 'in_progress'],
      ['✓', 'completed'],
      ['○', 'open'],
      ['⟳', 'async'],
      ['⏸', 'deferred'],
      ['✔', 'closed'],
      ['✕', 'cancelled']
    ];
    const resolveStatus = (text) => {
      const trimmed = String(text || '').trim();
      for (const [sym, key] of prefixMap) {
        if (trimmed.startsWith(sym)) return key;
      }
      return '';
    };
    for (const el of document.querySelectorAll('.bases-table-cell[data-property="formula.status_badge"] .bases-rendered-value, .bases-table-cell[data-property="formula.current_badge"] .bases-rendered-value')) {
      const st = resolveStatus(el.textContent);
      if (st) {
        if (el.getAttribute('data-ad-status') !== st) el.setAttribute('data-ad-status', st);
      } else if (el.hasAttribute('data-ad-status')) {
        el.removeAttribute('data-ad-status');
      }
    }
    for (const callout of document.querySelectorAll('.callout[data-callout="ad-status"]')) {
      const titleEl = callout.querySelector('.callout-title-inner');
      const st = resolveStatus(titleEl ? titleEl.textContent : '');
      if (st) {
        if (callout.getAttribute('data-ad-status') !== st) callout.setAttribute('data-ad-status', st);
      } else if (callout.hasAttribute('data-ad-status')) {
        callout.removeAttribute('data-ad-status');
      }
    }
  }
  registerStatusBadgeObserver() {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    let timer = null;
    const schedule = () => {
      if (timer || this.dead) return;
      timer = setTimeout(() => {
        timer = null;
        if (!this.dead) this.syncStatusBadgeAttributes();
      }, 120);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    this.register(() => {
      if (timer) clearTimeout(timer);
      observer.disconnect();
    });
  }
  async openTelemetry(reveal = true) {
    if (!this.telemetryOpening) {
      this.telemetryOpening = Promise.resolve().then(() => this.ensureTelemetryLeaf(reveal)).finally(() => {
        this.telemetryOpening = null;
      });
    }
    const leaf = await this.telemetryOpening;
    if (leaf && reveal) {
      const ws = this.app.workspace;
      await ws.revealLeaf(leaf);
      ws.setActiveLeaf(leaf, { focus: true });
    }
    return leaf;
  }
  async ensureTelemetryLeaf(reveal) {
    const ws = this.app.workspace;
    const { TYPE, LEGACY_TYPES } = this.telemetry;
    const canonical = ws.getLeavesOfType(TYPE);
    const legacy = LEGACY_TYPES.flatMap((type) => ws.getLeavesOfType(type));
    const active = ws.getMostRecentLeaf?.();
    const selected = legacy.find((candidate) =>
      candidate.parent?.children?.[candidate.parent.currentTab ?? 0] === candidate);
    let leaf = canonical[0] || (legacy.includes(active) ? active : selected || legacy[0]);
    if (leaf && !canonical.includes(leaf)) {
      await leaf.setViewState({ ...leaf.getViewState(), type: TYPE, active: leaf === active });
    }
    if (!leaf && (reveal || !this.settings.telemetryInitialized)) {
      const office = this.leaves()[0];
      leaf = office?.parent && typeof ws.createLeafInParent === 'function'
        ? ws.createLeafInParent(office.parent, -1)
        : ws.getLeftLeaf(false);
      if (leaf) {
        await leaf.setViewState({ type: TYPE, active: reveal });
        leaf.setPinned?.(true);
        if (!reveal && active) ws.setActiveLeaf(active, { focus: false });
      }
    }
    if (!leaf) return null;
    for (const duplicate of [...canonical, ...legacy]) {
      if (duplicate !== leaf) duplicate.detach();
    }
    if (selected === leaf) leaf.parent?.selectTab?.(leaf);
    if (legacy.length || canonical.length > 1) ws.requestSaveLayout?.();
    if (!this.settings.telemetryInitialized) {
      this.settings.telemetryInitialized = true;
      await this.saveData(this.settings);
    }
    return leaf;
  }
  async openGraphLeaf() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(AGENTDECK_GRAPH_TYPE)[0];
    if (!leaf) {
      const home = this.documentLeaf();
      if (home) ws.setActiveLeaf(home, { focus: false });
      leaf = ws.getLeaf('tab');
      if (leaf) await leaf.setViewState({ type: AGENTDECK_GRAPH_TYPE, active: true });
    }
    if (leaf) {
      await ws.revealLeaf(leaf);
      ws.setActiveLeaf(leaf, { focus: true });
    }
    return leaf;
  }
  async openAgentDeckGraph({ project, focusId } = {}) {
    this.openingAgentDeckGraph ||= this.openGraphLeaf().finally(() => { this.openingAgentDeckGraph = null; });
    const leaf = await this.openingAgentDeckGraph;
    if (project || focusId) leaf?.view?.focusNode?.(focusId, project);
    return leaf;
  }
  async openLocalGraph(type) {
    const ws = this.app.workspace;
    if (this.openingLocalGraph) return this.openingLocalGraph;
    this.openingLocalGraph = (async () => {
      const file = ws.getActiveFile();
      let leaf = ws.getLeavesOfType(type)[0];
      if (!leaf) {
        const anchor = ws.getRightLeaf(false);
        leaf = anchor?.parent && ws.createLeafInParent
          ? ws.createLeafInParent(anchor.parent, -1) : ws.getRightLeaf(true);
        if (leaf) await leaf.setViewState({ type, active: false });
      }
      if (!leaf) return null;
      leaf.view.setSource?.(file);
      await ws.revealLeaf(leaf);
      return leaf;
    })();
    try {
      return await this.openingLocalGraph;
    } finally {
      this.openingLocalGraph = null;
    }
  }
  readGraphPreset() {
    try {
      const presetPath = path.join(this.root, '.agentdeck', 'state', 'graph-preset.json');
      if (!fs.existsSync(presetPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(presetPath, 'utf8').replace(/^\uFEFF/, ''));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  scheduleNativeGraphSync(delayMs = 220) {
    if (this.dead || this.quitting) return;
    if (this.graphSyncTimer) clearTimeout(this.graphSyncTimer);
    this.graphSyncTimer = setTimeout(() => {
      this.graphSyncTimer = null;
      if (!this.dead && !this.quitting) {
        this.syncNativeGraphs().catch((err) => console.warn('[AgentDeck Graph]', err));
      }
    }, delayMs);
  }
  classifyGraphNode(nodeId) {
    const id = String(nodeId || '');
    if (id === '工作台.md' || id === 'Dashboard.md') return 'dashboard';
    if (/^(?:项目|Projects)\/([^/]+)\/\1\.md$/.test(id)) return 'project_hub';
    try {
      if (this.app.metadataCache?.getCache?.(id)?.frontmatter?.ad_type === 'project_hub') return 'project_hub';
    } catch { /* ignore */ }
    if (/^(?:.*\/)?[a-z]{2,4}-[a-z0-9.]+_.+(?:\.md)?$/i.test(id)) return 'card';
    return 'other';
  }
  formatShortGraphLabel(nodeId, kind, isLocal) {
    const base = path.posix.basename(String(nodeId || '').replace(/\\/g, '/')).replace(/\.md$/i, '');
    if (kind === 'dashboard' || kind === 'project_hub') return base;
    const m = /^([a-z]{2,4}-[a-z0-9.]+)_(.+)$/i.exec(base);
    if (!m) {
      const limit = isLocal ? 12 : 9;
      const chars = [...base];
      return chars.length > limit ? chars.slice(0, limit).join('') + '…' : base;
    }
    const code = m[1];
    let title = m[2].trim();
    // Strip redundant leading project/code echo so short labels show the actual topic.
    const folderMatch = /^(?:项目|Projects)\/([^/]+)\//.exec(String(nodeId || '').replace(/\\/g, '/'));
    if (folderMatch) {
      const proj = folderMatch[1];
      if (title.toLowerCase().startsWith(proj.toLowerCase())) {
        const rest = title.slice(proj.length).replace(/^[\s:：·\-—_]+/, '');
        if (rest.length >= 2) title = rest;
      }
    }
    const shortCodeTail = code.replace(/^[a-z]+-/i, '');
    if (shortCodeTail && title.toLowerCase().startsWith(shortCodeTail.toLowerCase())) {
      const rest = title.slice(shortCodeTail.length).replace(/^[\s:：·\-—_]+/, '');
      if (rest.length >= 2) title = rest;
    }
    const maxChars = isLocal ? 10 : 7;
    const compact = title.replace(/\s+/g, '');
    const chars = [...compact];
    const clipped = chars.length > maxChars ? chars.slice(0, maxChars).join('') + '…' : compact;
    return clipped ? `${code} ${clipped}` : code;
  }
  applyGraphNodeMetadata(renderer, isLocal) {
    const nodes = renderer?.nodes;
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node.id !== 'string') continue;
      if (!isLocal) {
        const file = this.app.vault.getAbstractFileByPath(node.id);
        const fm = file && this.app.metadataCache.getFileCache(file)?.frontmatter;
        node._adHistorical = this.graphLayout.historyKind(fm) !== 'current';
      }
      if (node._adLabelMode !== (isLocal ? 'local' : 'global')) {
        const kind = this.classifyGraphNode(node.id);
        const label = this.formatShortGraphLabel(node.id, kind, isLocal);
        node._adKind = kind;
        node._adShortLabel = label;
        node._adLabelMode = isLocal ? 'local' : 'global';
        if (typeof node.getDisplayText === 'function') {
          node.getDisplayText = () => node._adShortLabel;
        }
      }
      if (!isLocal) {
        const targetWeight = node._adKind === 'dashboard' ? 45 : (node._adKind === 'project_hub' ? 20 : 0);
        if (targetWeight && Number(node.weight || 0) < targetWeight) {
          node.weight = targetWeight;
          if (!node._adWeightBoosted) {
            node._adWeightBoosted = true;
            try { node.initGraphics?.(); } catch { /* ignore */ }
          }
        }
      }
      if (node.text && node._adShortLabel && node.text.text !== node._adShortLabel) {
        node.text.text = node._adShortLabel;
      }
    }
  }
  patchGraphRenderer(leaf) {
    const view = leaf?.view;
    const renderer = view?.renderer;
    if (!renderer) return;
    const isLocal = leaf.getViewState?.()?.type === 'localgraph';
    this.applyGraphNodeMetadata(renderer, isLocal);
    if (renderer._adGraphPatched) return;
    renderer._adGraphPatched = true;

    if (typeof renderer.setData === 'function') {
      const origSetData = renderer.setData.bind(renderer);
      renderer.setData = (...args) => {
        const res = origSetData(...args);
        try {
          this.applyGraphNodeMetadata(renderer, isLocal);
        } catch { /* ignore */ }
        return res;
      };
    }

    const ticker = renderer.px?.ticker;
    if (ticker && typeof ticker.add === 'function') {
      const onTick = () => {
        if (this.dead) return;
        const nodes = renderer.nodes;
        if (!Array.isArray(nodes)) return;
        const hovering = Boolean(renderer.hovernode);
        for (const node of nodes) {
          if (!node) continue;
          if (!node._adKind && typeof node.id === 'string') {
            const kind = this.classifyGraphNode(node.id);
            node._adKind = kind;
            node._adShortLabel = this.formatShortGraphLabel(node.id, kind, isLocal);
            node._adLabelMode = isLocal ? 'local' : 'global';
            if (typeof node.getDisplayText === 'function') {
              node.getDisplayText = () => node._adShortLabel;
            }
          }
          if (!isLocal) {
            const targetWeight = node._adKind === 'dashboard' ? 45 : (node._adKind === 'project_hub' ? 20 : 0);
            if (targetWeight && Number(node.weight || 0) < targetWeight) {
              node.weight = targetWeight;
              if (!node._adWeightBoosted) {
                node._adWeightBoosted = true;
                try { node.initGraphics?.(); } catch { /* ignore */ }
              }
            }
          }
          if (!hovering && node._adHistorical && node.circle?.alpha > 0.66) node.circle.alpha = 0.66;
          const txt = node.text;
          if (!txt) continue;
          if (node._adShortLabel && txt.text !== node._adShortLabel) {
            txt.text = node._adShortLabel;
          }
          if (!hovering) {
            if (isLocal) {
              txt.visible = true;
              if (txt.alpha < 0.92) txt.alpha = 0.92;
            } else if (node._adKind === 'dashboard' || node._adKind === 'project_hub') {
              txt.visible = true;
              if (txt.alpha < 0.96) txt.alpha = 0.96;
            }
          }
        }
      };
      // Priority -10 runs after Obsidian's default (0) tick and before Pixi's LOW (-25) render pass.
      ticker.add(onTick, undefined, -10);
      try { renderer.changed?.(); } catch { /* ignore */ }
      this.graphTickerCleanups ||= [];
      this.graphTickerCleanups.push(() => {
        try { ticker.remove(onTick); } catch { /* ignore */ }
      });
    }
  }
  async syncNativeGraphs() {
    if (this.syncingGraphs) { this.scheduleNativeGraphSync(); return; }
    const preset = this.readGraphPreset();
    if (!preset?.global && !preset?.local) return;
    this.syncingGraphs = true;
    try {
      let settingsChanged = false;
      const presetVersion = Number(preset.version || 1);

      // 1. Sync Obsidian's native Global Graph plugin in-process so Obsidian's
      //    memory flush never overwrites AgentDeck's preset with stale empty defaults.
      if (preset.global) {
        const graphPlugin = this.app.internalPlugins?.getPluginById?.('graph');
        const instance = graphPlugin?.enabled ? graphPlugin.instance : null;
        if (instance) {
          const current = instance.options || {};
          const emptyColors = !Array.isArray(current.colorGroups) || current.colorGroups.length === 0;
          const versionChanged = Number(this.settings.appliedGraphPresetVersion || 0) !== presetVersion;
          const hashChanged = Boolean(preset.hash && this.settings.appliedGraphPresetHash !== preset.hash);
          const search = this.graphLayout.graphSearch(current.search ?? preset.global.search,
            this.graphLayout.historyOptions(this.settings, 'graph'));
          if (emptyColors || versionChanged || hashChanged || search !== current.search) {
            const nextGlobal = emptyColors || versionChanged
              ? { ...current, ...preset.global }
              : hashChanged ? { ...current, colorGroups: preset.global.colorGroups } : { ...current };
            nextGlobal.search = search;
            instance.options = nextGlobal;
            if (typeof instance.saveOptions === 'function') instance.saveOptions();
            for (const leaf of this.app.workspace.getLeavesOfType('graph')) {
              try {
                const view = leaf.view;
                if (view?.dataEngine && typeof view.dataEngine.setOptions === 'function') {
                  view.dataEngine.setOptions(nextGlobal);
                } else if (typeof leaf.rebuildView === 'function') {
                  await leaf.rebuildView();
                }
              } catch { /* ignore transient view state */ }
            }
            if (preset.hash) {
              this.settings.appliedGraphPresetHash = preset.hash;
              this.settings.appliedGraphPresetVersion = presetVersion;
              settingsChanged = true;
            }
          }
        }
        for (const leaf of this.app.workspace.getLeavesOfType('graph')) {
          try { this.patchGraphRenderer(leaf); } catch { /* ignore */ }
        }
      }

      // 2. Sync Obsidian's native Local Graph leaves (1-hop corner-friendly preset + status colors)
      //    without touching leaves whose preset version & hash were already applied.
      if (preset.local) {
        const leaves = this.app.workspace.getLeavesOfType('localgraph');
        const syncedLeaves = (this.settings.appliedLocalGraphLeaves && typeof this.settings.appliedLocalGraphLeaves === 'object')
          ? { ...this.settings.appliedLocalGraphLeaves }
          : {};
        const activeIds = new Set(leaves.map((l) => l.id).filter(Boolean));
        for (const id of Object.keys(syncedLeaves)) {
          if (!activeIds.has(id)) delete syncedLeaves[id];
        }
        const localToken = `${presetVersion}:${preset.hash || ''}`;
        for (const leaf of leaves) {
          const vs = leaf.getViewState?.();
          if (!vs || vs.type !== 'localgraph') continue;
          const opts = vs.state?.options || {};
          const emptyColors = !Array.isArray(opts.colorGroups) || opts.colorGroups.length === 0;
          const knownToken = leaf.id ? String(syncedLeaves[leaf.id] || '') : '';
          const knownVersion = Number(knownToken.split(':')[0] || 0);
          const versionChanged = knownVersion !== presetVersion;
          const tokenChanged = Boolean(preset.hash && knownToken !== localToken);
          const search = this.graphLayout.graphSearch(opts.search ?? preset.local.search,
            this.graphLayout.historyOptions(this.settings, 'local'));
          if (emptyColors || versionChanged || tokenChanged || search !== opts.search) {
            const nextLocal = emptyColors || versionChanged || !knownToken
              ? { ...opts, ...preset.local }
              : tokenChanged ? { ...opts, colorGroups: preset.local.colorGroups } : { ...opts };
            try {
              nextLocal.search = search;
              await leaf.setViewState({
                ...vs,
                active: this.app.workspace.activeLeaf === leaf,
                state: { ...(vs.state || {}), options: nextLocal }
              });
              if (leaf.id && preset.hash) {
                syncedLeaves[leaf.id] = localToken;
                settingsChanged = true;
              }
            } catch { /* ignore transient view state */ }
          }
          try { this.patchGraphRenderer(leaf); } catch { /* ignore */ }
        }
        if (settingsChanged) this.settings.appliedLocalGraphLeaves = syncedLeaves;
      }

      if (settingsChanged) await this.saveData(this.settings);
    } finally {
      this.syncingGraphs = false;
    }
  }
  leaves() {
    return this.app.workspace.getLeavesOfType(TYPE);
  }
  rootDocuments() {
    const documents = [];
    this.app.workspace.iterateRootLeaves(leaf => {
      if (leaf.getViewState().type === 'markdown') documents.push(leaf);
    });
    return documents;
  }
  documentLeaf() {
    const documents = this.rootDocuments();
    const dashboards = this.lang === 'en' ? ['Dashboard.md', '工作台.md'] : ['工作台.md', 'Dashboard.md'];
    return dashboards.map(name => documents.find(l => l.getViewState().state?.file === name))
      .find(Boolean) || documents[0] ||
      this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit);
  }
  isDocked(leaf) {
    const { leftSplit } = this.app.workspace;
    const group = leaf?.parent;
    return group?.parent === leftSplit && leftSplit.children.at(-1) === group;
  }
  layoutChanged() {
    if (this.dead || this.quitting || this.opening) return;
    this.scheduleNativeGraphSync(260);
    if (!this.telemetryOpening && this.telemetry.LEGACY_TYPES.some(
      (type) => this.app.workspace.getLeavesOfType(type).length)) {
      this.openTelemetry(false).catch((error) => console.warn('[AgentDeck Telemetry]', error));
    }
    const list = this.leaves();
    if (list.length) {
      this.hadView = true;
      const preferred = list.find(leaf => this.isDocked(leaf)) || list[0];
      for (const extra of list) if (extra !== preferred) extra.detach();
      return;
    }
    if (this.hadView && !this.closeTimer) {
      this.closeTimer = setTimeout(() => {
        this.closeTimer = null;
        if (!this.dead && !this.quitting && !this.opening && !this.leaves().length) {
          this.hadView = false;
          this.rememberClosed(true);
        }
      }, 180);
    }
  }
  rememberClosed(value) {
    if (Boolean(this.settings.manuallyClosed) === value) return;
    this.settings.manuallyClosed = value;
    return this.saveData(this.settings);
  }
  open(options = {}) {
    if (this.opening) return this.opening;
    this.opening = this.place(options)
      .catch((e) => {
        console.error('[Agent 办公室]', e);
        new Notice(ui(this.lang).officeFailed + e.message);
      })
      .finally(() => {
        this.opening = null;
      });
    return this.opening;
  }
  async restoreRecommendedLayout(reveal) {
    const ws = this.app.workspace;
    const layout = ws.getLayout();
    const newId = () => require('node:crypto').randomBytes(8).toString('hex');
    const tab = (state, properties = {}) => ({ id: newId(), type: 'leaf', state, ...properties });
    const group = (children, dimension) => ({ id: newId(), type: 'tabs', children, currentTab: 0, dimension });
    const sidebarTypes = new Set(['file-explorer', TYPE, LOCAL_GRAPH_TYPE, this.telemetry.TYPE, ...this.telemetry.LEGACY_TYPES]);
    const saved = new Map();
    const removeManaged = (node) => {
      if (node.type === 'leaf') {
        const type = node.state.type;
        if (!sidebarTypes.has(type)) return true;
        if (!saved.has(type)) saved.set(type, node);
        return false;
      }
      const activeId = node.children?.[node.currentTab ?? 0]?.id;
      node.children = (node.children ?? []).filter(removeManaged);
      if (node.type === 'tabs') node.currentTab = Math.max(0, node.children.findIndex(child => child.id === activeId));
      return node.children.length > 0;
    };
    for (const split of [layout.left, layout.main, layout.right]) {
      split.children = (split.children ?? []).filter(removeManaged);
    }
    const leftOther = layout.left.children.flatMap(function leaves(node) {
      return node.type === 'leaf' ? [node] : node.children.flatMap(leaves);
    }).filter(leaf => leaf.state?.type !== 'empty');
    const leafFor = (type, ...alternates) => {
      const leaf = [type, ...alternates].map(key => saved.get(key)).find(Boolean) || tab({ type, state: {} });
      if (leaf.state.type !== type) leaf.state = { type, state: {} };
      return leaf;
    };
    const explorer = leafFor('file-explorer');
    const office = leafFor(TYPE);
    const local = leafFor(LOCAL_GRAPH_TYPE);
    const telemetry = leafFor(this.telemetry.TYPE, ...this.telemetry.LEGACY_TYPES);
    const copy = ui(this.lang);
    Object.assign(office.state, { icon: 'armchair', title: copy.officeTitle });
    Object.assign(local.state, { icon: 'network', title: copy.localGraph.title });
    Object.assign(telemetry.state, { icon: 'chart-no-axes-combined', title: this.telemetry.COPY[this.lang].title });
    layout.left.children = [group([explorer, ...leftOther], 52), group([office, local, telemetry], 48)];
    layout.left.width = 344;
    layout.left.collapsed = false;
    layout.right.collapsed = true;

    const preferred = this.lang === 'en' ? ['Dashboard.md', '工作台.md'] : ['工作台.md', 'Dashboard.md'];
    const path = preferred.find(file => this.app.vault.getAbstractFileByPath(file) instanceof TFile);
    if (path) {
      const tabs = [];
      const collectTabs = (node) => {
        if (node.type === 'tabs') tabs.push(node);
        else node.children?.forEach(collectTabs);
      };
      collectTabs(layout.main);
      let dashboardGroup = tabs.find(item => item.children.some(child => child.state?.state?.file === path));
      let dashboard = dashboardGroup?.children.find(child => child.state?.state?.file === path);
      if (!dashboard) {
        dashboard = tab({ type: 'markdown', state: { file: path, mode: 'preview' } });
        dashboardGroup = tabs[0];
        if (!dashboardGroup) {
          dashboardGroup = group([]);
          layout.main.children.push(dashboardGroup);
        }
        const replaceEmpty = dashboardGroup.children.length === 1 && dashboardGroup.children[0].state.type === 'empty';
        if (replaceEmpty) dashboardGroup.children[0] = dashboard;
        else dashboardGroup.children.unshift(dashboard);
      }
      dashboard.pinned = true;
      dashboard.state.pinned = true;
      dashboardGroup.currentTab = dashboardGroup.children.indexOf(dashboard);
      layout.active = dashboard.id;
    } else {
      layout.active = office.id;
    }

    await ws.changeLayout(layout);
    const leaf = this.leaves().find(candidate => candidate.id === office.id);
    if (!leaf) throw new Error(ui(this.lang).layoutMissing);
    const focusFile = this.app.workspace.getActiveFile();
    for (const graph of ws.getLeavesOfType(LOCAL_GRAPH_TYPE)) graph.view.setSource?.(focusFile);
    if (reveal) await ws.revealLeaf(leaf);
    this.settings.officeInitialized = true;
    this.settings.telemetryInitialized = true;
    this.settings.manuallyClosed = false;
    this.hadView = true;
    await this.saveData(this.settings);
    ws.requestSaveLayout?.();
    return leaf;
  }
  async place({ restore = false, reveal = true }) {
    clearTimeout(this.closeTimer);
    this.closeTimer = null;
    if (restore || !this.settings.officeInitialized) return this.restoreRecommendedLayout(reveal);
    const ws = this.app.workspace;
    const old = this.leaves();
    let leaf = old.find(candidate => this.isDocked(candidate)) || old[0];
    if (!leaf) {
      const local = ws.getLeavesOfType(LOCAL_GRAPH_TYPE).find(candidate => this.isDocked(candidate));
      const telemetry = ws.getLeavesOfType(this.telemetry.TYPE).find(candidate => this.isDocked(candidate));
      const anchor = local || telemetry;
      leaf = anchor && ws.createLeafInParent ? ws.createLeafInParent(anchor.parent, 0) : ws.getLeftLeaf(true);
      if (!leaf) throw new Error(ui(this.lang).dockFailed);
      try {
        await leaf.setViewState({ type: TYPE, active: false });
        leaf.setPinned?.(true);
      } catch (error) {
        leaf.detach();
        throw error;
      }
    }
    for (const duplicate of old) if (duplicate !== leaf) duplicate.detach();
    if (reveal) {
      await ws.revealLeaf(leaf);
      ws.setActiveLeaf(leaf, { focus: true });
    }
    await this.rememberClosed(false);
    ws.requestSaveLayout?.();
    this.hadView = true;
    return leaf;
  }
  subscribe(fn) {
    this.listeners.add(fn);
    if (!this.worker) this.startWorker();
    if (this.latest) fn(this.latest);
    return () => {
      this.listeners.delete(fn);
      if (!this.listeners.size) this.stopWorker();
    };
  }
  startWorker() {
    const w = new window.Worker(this.workerURL, { name: 'AgentDeck office reader' });
    this.worker = w;
    this.workers.add(w);
    w.onmessage = ({ data: msg }) => {
      if (msg.type === 'closed') {
        this.disposeWorker(w);
        return;
      }
      if (w !== this.worker) return;
      if (msg.type === 'snapshot') {
        this.latest = msg.snapshot;
        this.handleAlerts(msg.snapshot);
        for (const fn of this.listeners) fn(msg.snapshot);
      } else if ((msg.type === 'tail' || msg.type === 'tailError') && msg.token === this.tailSeq)
        this.logListener?.(msg);
      else if (msg.type === 'error') this.readerError(msg.message);
    };
    w.onerror = (e) => {
      if (this.worker === w) this.readerError(e.message);
    };
    w.postMessage({ modulePath: path.join(this.dir, 'reader.cjs'), root: this.root });
  }
  handleAlerts(snap) {
    const alerts = snap?.pendingAlerts;
    if (!alerts) return;
    if (!this.seenAlertIds) {
      this.seenAlertIds = new Set([
        ...(alerts.handoffs || []).map((h) => h.id),
        ...(alerts.stagedCommands || []).map((c) => c.id),
      ]);
      return;
    }
    const notifyItem = (title, body, copyCmd) => {
      const frag = document.createDocumentFragment();
      const wrap = document.createElement('div');
      wrap.className = 'ad-notice-wrap';
      const head = document.createElement('div');
      head.className = 'ad-notice-title';
      head.textContent = title;
      const desc = document.createElement('div');
      desc.className = 'ad-notice-body';
      desc.textContent = body;
      wrap.append(head, desc);
      if (copyCmd) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ad-notice-copy';
        btn.textContent = ui(this.lang).copyCommand;
        btn.onclick = () => {
          navigator.clipboard?.writeText(copyCmd).then(() => new Notice(ui(this.lang).copied)).catch(() => {});
        };
        wrap.append(btn);
      }
      frag.append(wrap);
      new Notice(frag, 12000);
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try { new Notification(title, { body }); } catch {}
      }
    };
    for (const h of alerts.handoffs || []) {
      if (this.seenAlertIds.has(h.id)) continue;
      this.seenAlertIds.add(h.id);
      notifyItem(`${ui(this.lang).webHandoff} ${h.code || h.taskId}`, h.summary, h.copyCmd);
    }
    for (const c of alerts.stagedCommands || []) {
      if (this.seenAlertIds.has(c.id)) continue;
      this.seenAlertIds.add(c.id);
      // In-progress agent work stages commands for tracking. Only a handoff asks for takeover.
      if (c.notify) notifyItem(ui(this.lang).stagedCommand, c.purpose);
    }
  }
  readerError(message) {
    console.warn('[Agent 办公室]', message);
    const latest = this.latest || { actors: [], tasks: [], health: {} };
    this.latest = { ...latest, health: { ...latest.health, raw: 'stale', rawError: message } };
    for (const fn of this.listeners) fn(this.latest);
  }
  tail(file, cb) {
    this.logListener = cb;
    const token = ++this.tailSeq;
    this.worker?.postMessage({ type: 'tail', file, token });
    return token;
  }
  endTail(token) {
    if (this.tailSeq === token) {
      this.logListener = null;
      this.worker?.postMessage({ type: 'tail', token: ++this.tailSeq });
    }
  }
  stopWorker() {
    const w = this.worker;
    this.worker = null;
    this.logListener = null;
    this.latest = null;
    if (w) {
      w.postMessage({ type: 'close' });
      w.deadline = setTimeout(() => this.disposeWorker(w), 1500);
    }
  }
  disposeWorker(w) {
    clearTimeout(w.deadline);
    w.onmessage = w.onerror = null;
    w.terminate();
    this.workers.delete(w);
  }
  async toggleCoordinatorRetention(id) {
    const previous = this.settings.retainedCoordinators;
    const retained = new Set(previous);
    const enabled = !retained.delete(id);
    if (enabled) retained.add(id);
    this.settings.retainedCoordinators = [...retained];
    try {
      await this.saveData(this.settings);
    } catch (error) {
      this.settings.retainedCoordinators = previous;
      throw error;
    }
    this.directoryRefreshers?.forEach(refresh => refresh());
    return enabled;
  }
  installHistoryCommands() {
    this.addCommand({
      id: 'toggle-coordinator-retention',
      name: this.lang === 'en' ? 'Toggle keeping this coordinator in the directory' : '切换当前统筹卡在直属目录中常驻',
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        const meta = file && this.app.metadataCache.getFileCache(file)?.frontmatter;
        if (meta?.ad_type !== 'sub_hub') return false;
        if (!checking) {
          this.toggleCoordinatorRetention(meta.task_id || file.path).then(enabled => {
            const en = this.lang === 'en';
            new Notice(enabled ? (en ? 'Coordinator kept visible' : '已设为常驻统筹')
              : (en ? 'Automatic grouping restored' : '已恢复自动分组'));
          }).catch(() => new Notice(this.lang === 'en' ? 'Could not save preference' : '未能保存常驻设置'));
        }
        return true;
      },
    });
    const toggles = [
      ['showGraphHistory', 'graph', '显示或隐藏全局图谱历史任务', 'Toggle global graph history'],
      ['showExplorerHistory', 'explorer', '显示或隐藏文件树历史任务', 'Toggle file explorer history'],
      ['showCancelledTasks', 'cancelled', '显示或隐藏已取消任务', 'Toggle cancelled tasks'],
    ];
    for (const [key, surface, zh, en] of toggles) {
      this.addCommand({
        id: 'toggle-task-history-' + surface,
        name: this.lang === 'en' ? en : zh,
        callback: async () => {
          const previous = this.settings[key];
          this.settings[key] = surface === 'cancelled' ? previous !== true : previous === false;
          try {
            await this.saveData(this.settings);
          } catch (error) {
            this.settings[key] = previous;
            throw error;
          }
          if (surface === 'cancelled') this.directoryRefreshers?.forEach(refresh => refresh());
          if (surface !== 'graph') this.refreshExplorerHistory?.();
          if (surface === 'explorer') return;
          const types = surface === 'graph' ? [AGENTDECK_GRAPH_TYPE] : [AGENTDECK_GRAPH_TYPE, LOCAL_GRAPH_TYPE];
          for (const type of types) {
            for (const leaf of this.app.workspace.getLeavesOfType(type)) leaf.view.scheduleRefresh?.();
          }
          await this.syncNativeGraphs();
        },
      });
    }
  }
  installHistoryFilter() {
    // Explorer rows are virtualized. Filter paths without moving the notes.
    const historyStyle = document.head.appendChild(document.createElement('style'));
    this.register(() => historyStyle.remove());
    const refreshHistory = () => {
      const rules = [];
      const options = this.graphLayout.historyOptions(this.settings, 'explorer');
      if (!options.showHistory || !options.showCancelled) {
        for (const file of this.app.vault.getMarkdownFiles()) {
          const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
          if (fm?.task_id && this.graphLayout.hiddenByHistory(fm, options)) {
            rules.push('.workspace-leaf-content[data-type="file-explorer"] .nav-file:has(> .nav-file-title[data-path="' +
              CSS.escape(file.path) + '"]) { display:none }');
          }
        }
      }
      historyStyle.textContent = rules.join('\n');
    };
    let historyTimer;
    const scheduleHistory = (note) => {
      if (note && this.selfWriteGuard?.isSuppressed(note.path)) return;
      clearTimeout(historyTimer);
      historyTimer = setTimeout(refreshHistory, 300);
    };
    this.register(() => clearTimeout(historyTimer));
    this.registerEvent(this.app.metadataCache.on('changed', scheduleHistory));
    this.registerEvent(this.app.metadataCache.on('resolved', scheduleHistory));
    this.registerEvent(this.app.vault.on('rename', scheduleHistory));
    this.registerEvent(this.app.vault.on('delete', scheduleHistory));
    this.app.workspace.onLayoutReady(scheduleHistory);
    this.refreshExplorerHistory = refreshHistory;
  }
  vaultRoot() {
    return this.root;
  }
  scheduleRefreshAll(delayMs = 150) {
    if (this.dead || this.quitting) return;
    clearTimeout(this.manualRefreshTimer);
    this.manualRefreshTimer = setTimeout(() => {
      this.manualRefreshTimer = null;
      if (this.dead || this.quitting) return;
      this.worker?.postMessage({ type: 'refreshSnapshot' });
      this.directoryRefreshers?.forEach(refresh => refresh());
      this.refreshExplorerHistory?.();
      this.scheduleNativeGraphSync(0);
    }, delayMs);
  }
  async changeCardStatus(fileOrPath, targetStatus, options = {}) {
    if (!this.cardActions) return null;
    const rawPath = typeof fileOrPath === 'string' ? fileOrPath : fileOrPath?.path;
    const relPath = String(rawPath || '').replace(/\\/g, '/');
    const file = typeof fileOrPath === 'string'
      ? this.app.vault.getAbstractFileByPath(relPath)
      : fileOrPath;
    if (!file) {
      new Notice(ui(this.lang).noteMoved);
      return null;
    }
    if (this.selfWriteGuard?.isInFlight(relPath)) return null;
    this.selfWriteGuard?.begin(relPath);
    try {
      const result = await this.cardActions.transitionCardFile({
        vaultRoot: this.vaultRoot(),
        relativePath: relPath,
        targetStatus,
        actor: 'human',
        reason: options.reason || '',
        lang: this.lang,
        readText: () => this.app.vault.read(file),
        writeText: (next) => this.app.vault.modify(file, next),
      });
      if (!result.changed) return result;
      new Notice(format(ui(this.lang).statusUpdated, { old: result.oldStatus, next: result.newStatus }), 3000);
      if (Array.isArray(result.staleChunks) && result.staleChunks.length > 0) {
        const items = result.staleChunks.map(c => '• ' + (c.title || c.id) + ' (' + c.id + ')').join('\n');
        new Notice(format(ui(this.lang).staleChunksWarn, { items }), 10000);
      }
      this.scheduleRefreshAll(150);
      return result;
    } catch (error) {
      new Notice(format(ui(this.lang).statusFailed, { error: error?.message || String(error) }), 5000);
      throw error;
    } finally {
      this.selfWriteGuard?.end(relPath);
    }
  }
  mountCardStatusControl(container, file, adType, rawStatus) {
    if (!this.cardActions || !container?.ownerDocument) return;
    const options = this.cardActions.statusOptionsForCard(adType, this.lang);
    if (!options.length) return;
    const doc = container.ownerDocument;
    const current = String(rawStatus || (adType === 'sub_hub' ? 'active' : 'open')).trim().toLowerCase();
    const wrap = doc.createElement('span');
    wrap.className = 'ad-status-control';
    const select = doc.createElement('select');
    select.className = 'ad-status-select' + (adType === 'sub_hub' ? ' ad-hub-status-select' : '');
    select.setAttribute('aria-label', ui(this.lang).statusSelectAria);
    for (const opt of options) {
      const optionEl = doc.createElement('option');
      optionEl.value = opt.value;
      optionEl.textContent = opt.label;
      if (opt.value === current) optionEl.selected = true;
      select.appendChild(optionEl);
    }
    if ([...select.options].some(o => o.value === current)) select.value = current;
    let activeValue = select.value;
    select.addEventListener('click', (event) => event.stopPropagation());
    select.addEventListener('change', async () => {
      const next = select.value;
      select.disabled = true;
      try {
        const res = await this.changeCardStatus(file, next);
        if (res?.changed) activeValue = res.newStatus;
        else select.value = activeValue;
      } catch {
        select.value = activeValue;
      } finally {
        select.disabled = false;
      }
    });
    wrap.appendChild(select);
    if (adType === 'task' && activeValue === 'completed') {
      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'ad-status-quick-close';
      closeBtn.textContent = ui(this.lang).quickCloseLabel;
      closeBtn.title = ui(this.lang).quickCloseTitle;
      closeBtn.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeBtn.disabled = true;
        select.disabled = true;
        try {
          await this.changeCardStatus(file, 'closed');
        } catch {
          closeBtn.disabled = false;
          select.disabled = false;
        }
      });
      wrap.appendChild(closeBtn);
    }
    container.appendChild(wrap);
  }
  openCardStatusPicker(file, adType, rawStatus) {
    if (!this.cardActions) return;
    const options = this.cardActions.statusOptionsForCard(adType, this.lang);
    if (!options.length) return;
    if (!obsidian.FuzzySuggestModal) {
      const next = adType === 'sub_hub'
        ? (String(rawStatus || 'active').toLowerCase() === 'archived' ? 'active' : 'archived')
        : (String(rawStatus || '').toLowerCase() === 'completed' ? 'closed' : null);
      if (next) this.changeCardStatus(file, next).catch(() => {});
      return;
    }
    const plugin = this;
    class StatusPickerModal extends StatusPickerBase {
      constructor(app) {
        super(app);
        this.setPlaceholder(ui(plugin.lang).statusPickerPlaceholder);
      }
      getItems() { return options; }
      getItemText(item) { return `${item.label} (${item.value})`; }
      onChooseItem(item) { plugin.changeCardStatus(file, item.value).catch(() => {}); }
    }
    new StatusPickerModal(this.app).open();
  }
  onunload() {
    this.dead = true;
    clearTimeout(this.closeTimer);
    clearTimeout(this.graphSyncTimer);
    clearTimeout(this.manualRefreshTimer);
    for (const cleanup of this.graphTickerCleanups || []) cleanup();
    this.graphTickerCleanups = [];
    this.listeners?.clear();
    this.stopWorker();
    for (const w of this.workers || []) this.disposeWorker(w);
    if (this.workerURL) URL.revokeObjectURL(this.workerURL);
  }
};
