'use strict';

const { INBOX_FILTER_KEY } = require('./graph-layout.js');
let nextRecentId = 0;

const COPY = {
  zh: {
    projects: '项目阵地', current: '当前任务', recent: '近期动态', quiet: '静默项目',
    noTasks: '此筛选下没有当前任务', noRecent: '暂无近期动态',
    ledger: '全部台账', map: '中心 MAP', workflow: '协同规范', hub: '打开项目主页', graph: '在星图中查看项目', clear: '清除项目筛选',
    all: '全部', attention: '待我处理', delivered: '近 7 天交付', pending: '待审', loading: '正在读取工作台…',
    commandBadge: '命令', handoffBadge: '交接',
    copyHint: '点击复制短号（Shift+点击复制 task_id）',
    copied: '已复制', copyFailed: '未能写入剪贴板',
    status: { in_progress: '进行中', async: '外部运行', open: '待开始', blocked: '阻塞',
      deferred: '暂缓', completed: '待验收', delivered: '已交付', closed: '已结案' },
  },
  en: {
    projects: 'Projects', current: 'Current Tasks', recent: 'Recent Activity', quiet: 'Quiet Projects',
    noTasks: 'No current tasks match these filters', noRecent: 'No recent activity',
    ledger: 'All Tasks', map: 'Central MAP', workflow: 'Workflow', hub: 'Open Project Hub', graph: 'Show project in graph', clear: 'Clear project filter',
    all: 'All', attention: 'Needs Attention', delivered: 'Delivered in 7 Days', pending: 'In Review', loading: 'Loading workbench…',
    commandBadge: 'Cmd', handoffBadge: 'Handoff',
    copyHint: 'Click to copy code (Shift+click for task_id)',
    copied: 'Copied', copyFailed: 'Could not write to the clipboard',
    status: { in_progress: 'In Progress', async: 'External', open: 'Ready', blocked: 'Blocked',
      deferred: 'Deferred', completed: 'Awaiting Review', delivered: 'Delivered', closed: 'Closed' },
  }
};
const FILTERS = ['all', 'open', 'in_progress', 'async', 'attention', 'deferred'];
const PROJECT_COUNTS = ['open', 'in_progress', 'async', 'blocked', 'completed', 'deferred', 'delivered'];
const STATUS = {
  in_progress: '●', async: '⟳', open: '○', blocked: '▲', deferred: 'Ⅱ', completed: '◷', delivered: '✓', closed: '✓',
};
const ACTIVE_TOTALS = new Set(['in_progress', 'attention', 'async']);
const TOTAL_FILTERS = new Set(FILTERS.filter((filter) => filter !== 'all'));
const RECENT_LIMIT = 8;
const AGENTS = {
  codex: 'CDX', antigravity: 'AGY', agy: 'AGY', gemini: 'GEM', claude: 'CC', dsh: 'DSH', 'remote-web': 'WEB',
};

const TASK_AGENTS = {
  codex: AGENTS.codex, cdx: AGENTS.codex,
  antigravity: AGENTS.antigravity, 'antigravity-cli': AGENTS.antigravity, agy: AGENTS.agy, gemini: AGENTS.antigravity,
  claude: AGENTS.claude, 'claude code': AGENTS.claude, 'claude-code': AGENTS.claude, cc: AGENTS.claude,
  dsh: AGENTS.dsh, deepseek: AGENTS.dsh, 'deepseek-direct': AGENTS.dsh,
};

function element(parent, tag, cls, content) {
  const el = parent.ownerDocument.createElement(tag);
  if (cls) el.className = cls;
  if (content !== undefined) el.textContent = content;
  parent.appendChild(el);
  return el;
}

function button(parent, cls, content, action, key) {
  const el = element(parent, 'button', cls, content);
  el.type = 'button';
  if (key) el.dataset.adFocus = key;
  el.addEventListener('click', action);
  return el;
}

function relativeTime(parent, updated, lang, now) {
  if (!updated) return;
  const minutes = Math.max(0, Math.floor((now - updated) / 60000));
  const unit = minutes >= 1440 ? 'day' : minutes >= 60 ? 'hour' : 'minute';
  const amount = Math.floor(minutes / ({ day: 1440, hour: 60, minute: 1 })[unit]);
  const el = element(parent, 'time', 'ad-wb-time',
    new Intl.RelativeTimeFormat(lang, { style: 'narrow', numeric: 'auto' }).format(-amount, unit));
  const date = new Date(updated);
  el.dateTime = date.toISOString();
  el.title = new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'medium' }).format(date);
}

async function writeClipboard(doc, value) {
  const clipboard = doc.defaultView?.navigator.clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(value);
      return true;
    } catch {
      // Obsidian can deny the Clipboard API for an unfocused pane or window.
    }
  }

  const previous = doc.activeElement;
  const buffer = element(doc.body, 'textarea', 'ad-wb-copy-buffer');
  buffer.value = value;
  buffer.readOnly = true;
  buffer.tabIndex = -1;
  buffer.setAttribute('aria-hidden', 'true');
  try {
    buffer.select();
    return doc.execCommand('copy');
  } catch {
    return false;
  } finally {
    buffer.remove();
    previous?.focus({ preventScroll: true });
  }
}

function createWorkbenchChild(MarkdownRenderChild, setIcon, Notice) {
  return class WorkbenchChild extends MarkdownRenderChild {
    constructor(container, plugin, sourcePath) {
      super(container);
      this.plugin = plugin;
      this.sourcePath = sourcePath;
      this.ui = plugin.workbenchUiState ??= {
        project: '', filter: 'all', groupOpen: new Map(), recentOpen: false, listeners: new Set(),
      };
      this.recentId = 'ad-wb-recent-' + ++nextRecentId;
    }

    onload() {
      this.root = element(this.containerEl, 'div', 'ad-workbench');
      element(this.root, 'p', 'ad-wb-empty', (COPY[this.plugin.lang] || COPY.zh).loading);
      this.onUiChange = () => this.render();
      this.ui.listeners.add(this.onUiChange);
      this.unsubscribe = this.plugin.subscribe((snapshot) => {
        if (!snapshot.workbench) return;
        this.lang = snapshot.lang || this.plugin.lang;
        this.data = snapshot.workbench;
        const signature = JSON.stringify([this.lang, Math.floor(Date.now() / 60000), this.data]);
        if (this.signature === signature) return;
        this.signature = signature;
        this.render();
      });
    }

    onunload() {
      this.unsubscribe?.();
      this.ui.listeners.delete(this.onUiChange);
      clearTimeout(this.copyTimer);
      this.root?.remove();
    }

    openLink(target, event) {
      return this.plugin.app.workspace.openLinkText(target, this.sourcePath,
        event?.ctrlKey || event?.metaKey ? 'tab' : false);
    }

    updateUi(changes) {
      Object.assign(this.ui, changes);
      for (const render of this.ui.listeners) render();
    }

    chooseProject(name) {
      this.updateUi({ project: name === this.ui.project ? '' : name });
    }

    revealSection(selector) {
      const reducedMotion = this.root.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      this.root.querySelector(selector)?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
    }

    renderProject(parent, project, quiet, now, copy) {
      const card = element(parent, 'div', quiet ? 'ad-wb-quiet-project' : 'ad-wb-project');
      const label = this.projectLabel(project.name);
      if (project.name === INBOX_FILTER_KEY) card.classList.add('ad-wb-inbox');
      const main = button(card, 'ad-wb-project-select', undefined,
        () => this.chooseProject(project.name), 'project:' + project.name);
      main.setAttribute('aria-pressed', String(project.name === this.ui.project));
      const top = element(main, 'span', 'ad-wb-project-top');
      if (!quiet) top.dataset.actions = project.hub ? '2' : '1';
      const name = element(top, 'strong', 'ad-wb-project-name', label);
      name.title = label;
      relativeTime(top, project.updated, this.lang, now);
      if (!quiet) {
        const metrics = element(main, 'span', 'ad-wb-project-metrics');
        const bar = element(main, 'span', 'ad-wb-stack');
        bar.setAttribute('aria-hidden', 'true');
        for (const key of PROJECT_COUNTS) {
          const value = project.counts[key];
          if (!value) continue;
          const label = key === 'delivered' ? copy.delivered : key === 'completed' ? copy.pending : copy.status[key];
          element(metrics, 'span', '', label + ' ' + value);
          if (key !== 'delivered') {
            const segment = element(bar, 'span', 'ad-wb-segment');
            segment.dataset.status = key;
            segment.style.flexGrow = String(value);
          }
        }
        if (!bar.children.length) bar.remove();
      }
      const actions = element(card, 'div', 'ad-wb-project-actions');
      const addAction = (key, actionLabel, icon, action) => {
        const control = button(actions, 'ad-wb-icon', undefined, action, key + ':' + project.name);
        control.setAttribute('aria-label', actionLabel + ' · ' + label);
        setIcon(control, icon);
      };
      if (project.hub) addAction('hub', copy.hub, 'file-text', (event) => this.openLink(project.hub, event));
      addAction('graph', copy.graph, 'git-fork', () => this.plugin.openAgentDeckGraph({ project: project.name }));
    }

    projectLabel(name) {
      return name === INBOX_FILTER_KEY ? this.data.inbox : name;
    }

    async copyReference(event, task, key, copy) {
      event.stopPropagation();
      event.preventDefault();
      const value = event.shiftKey ? task.taskId || task.code : task.code || task.taskId;
      const copied = await writeClipboard(this.root.ownerDocument, value);
      new Notice(copied ? copy.copied + ' ' + value : copy.copyFailed, 1800);
      if (!copied || !this.root.isConnected) return;

      clearTimeout(this.copyTimer);
      this.root.querySelector('.ad-wb-code.is-copied')?.classList.remove('is-copied');
      this.copiedKey = key;
      [...this.root.querySelectorAll('.ad-wb-code')]
        .find((chip) => chip.dataset.adFocus === key)?.classList.add('is-copied');
      this.copyTimer = setTimeout(() => {
        this.copiedKey = '';
        this.root.querySelector('.ad-wb-code.is-copied')?.classList.remove('is-copied');
      }, 1200);
    }

    renderRows(parent, rows, now, copy) {
      for (const task of rows) {
        const row = element(parent, 'div', 'ad-wb-row');
        const status = task.status === 'completed' && task.review === 'passed' ? 'delivered' : task.status;
        row.dataset.status = status;
        if (task.attention) row.dataset.attention = 'true';
        const state = element(row, 'span', 'ad-wb-status', STATUS[status]);
        state.setAttribute('aria-label', copy.status[status]);
        const content = element(row, 'div', 'ad-wb-task-content');
        const rowKey = task.file + ':' + parent.dataset.list;
        if (task.code || task.taskId) {
          const key = 'copy:' + rowKey;
          const chip = button(content, 'ad-wb-code', task.code || task.taskId,
            (event) => this.copyReference(event, task, key, copy), key);
          chip.title = copy.copyHint;
          if (this.copiedKey === key) chip.classList.add('is-copied');
        }
        const link = button(content, 'ad-wb-task-link', undefined,
          (event) => this.openLink(task.file, event), 'task:' + rowKey);
        link.title = task.title;
        element(link, 'span', 'ad-wb-task-title', task.title);
        row.addEventListener('click', (event) => {
          if (!event.target.closest('button')) this.openLink(task.file, event);
        });
        let badge;
        if (status === 'blocked' || (status === 'completed' && task.review === 'failed')) {
          badge = ['blocked', copy.status.blocked];
        } else if (status === 'completed') {
          badge = ['pending', copy.pending];
        } else if (task.hasPendingCommands || task.stagedCommands > 0) {
          badge = ['commands', copy.commandBadge + (task.stagedCommands > 0 ? ' ' + task.stagedCommands : '')];
        } else if (task.handoffPending) {
          badge = ['handoff', copy.handoffBadge];
        } else if (status === 'in_progress' || status === 'async') {
          const agent = String(task.agent || '').trim().toLowerCase().split(':', 1)[0];
          if (Object.hasOwn(TASK_AGENTS, agent)) badge = ['agent', TASK_AGENTS[agent]];
        }
        if (badge) {
          const [kind, label] = badge;
          element(row, 'span', 'ad-wb-task-tag', label).dataset.kind = kind;
        }
        relativeTime(row, task.updated, this.lang, now);
      }
    }

    render() {
      if (!this.data) return;
      const doc = this.root.ownerDocument;
      const focus = this.root.contains(doc.activeElement) ? doc.activeElement.dataset.adFocus : '';
      const copy = COPY[this.lang] || COPY.zh;
      const data = this.data;
      const now = Date.now();
      if (this.ui.project && !data.projects.some((project) => project.name === this.ui.project)) this.ui.project = '';
      const { project: selected, filter, groupOpen, recentOpen } = this.ui;
      const quietScrollLeft = this.root.querySelector('.ad-wb-quiet')?.scrollLeft ?? 0;
      this.root.replaceChildren();
      this.root.dataset.ready = 'true';

      const top = element(this.root, 'div', 'ad-wb-top');
      const metrics = element(top, 'div', 'ad-wb-totals');
      for (const key of [...TOTAL_FILTERS, 'delivered']) {
        if (!data.totals[key]) continue;
        const toggleFilter = TOTAL_FILTERS.has(key);
        let action;
        if (toggleFilter) {
          action = () => this.updateUi({ filter: this.ui.filter === key ? 'all' : key });
        } else if (key === 'delivered') {
          action = () => {
            this.updateUi({ recentOpen: true });
            this.revealSection('.ad-wb-recent');
          };
        }
        const item = action
          ? button(metrics, 'ad-wb-total', undefined, action, 'total:' + key)
          : element(metrics, 'span', 'ad-wb-total');
        if (toggleFilter) item.setAttribute('aria-pressed', String(filter === key));
        if (ACTIVE_TOTALS.has(key)) item.dataset.status = key;
        element(item, 'strong', '', data.totals[key]);
        element(item, 'span', '', copy[key] || copy.status[key]);
      }
      if (!metrics.children.length) metrics.remove();
      if (this.plugin.workbenchLinks?.length) {
        const nav = element(top, 'nav', 'ad-wb-nav');
        for (const { key, href } of this.plugin.workbenchLinks) {
          const link = element(nav, 'a', 'external-link', copy[key]);
          link.href = href;
        }
      }
      if (!top.children.length) top.remove();

      element(this.root, 'h2', 'ad-wb-heading', copy.projects);
      const grid = element(this.root, 'div', 'ad-wb-projects');
      const quiet = data.projects.filter((project) => project.quiet);
      for (const project of data.projects.filter((project) => !project.quiet)) {
        this.renderProject(grid, project, false, now, copy);
      }
      if (quiet.length) {
        const strip = element(this.root, 'div', 'ad-wb-quiet');
        element(strip, 'span', 'ad-wb-quiet-heading', copy.quiet);
        for (const project of quiet) this.renderProject(strip, project, true, now, copy);
        strip.scrollLeft = quietScrollLeft;
      }

      element(this.root, 'h2', 'ad-wb-heading ad-wb-current', copy.current);
      const toolbar = element(this.root, 'div', 'ad-wb-toolbar');
      const filters = element(toolbar, 'div', 'ad-wb-filters');
      for (const key of FILTERS) {
        const control = button(filters, 'ad-wb-filter', copy[key] || copy.status[key],
          () => this.updateUi({ filter: key }), 'filter:' + key);
        control.setAttribute('aria-pressed', String(filter === key));
      }
      if (selected) {
        const selectedLabel = this.projectLabel(selected);
        const clear = button(toolbar, 'ad-wb-filter ad-wb-selection', selectedLabel + ' ×', () => {
          this.updateUi({ project: '' });
          this.root.querySelector('[data-ad-focus="filter:all"]')?.focus();
        }, 'clear');
        clear.setAttribute('aria-label', copy.clear + ' · ' + selectedLabel);
      }
      const base = this.lang === 'en' ? 'Tasks.base' : '任务索引.base';
      button(toolbar, 'ad-wb-ledger', copy.ledger, (event) => this.openLink(base + '#' + copy.ledger, event), 'ledger');
      const visible = data.current.filter((task) => {
        if (selected && task.project !== selected) return false;
        if (filter === 'attention') return task.attention;
        if (filter === 'open') return task.ready;
        return filter === 'all' || task.status === filter;
      });
      const rows = element(this.root, 'div', 'ad-wb-rows');
      rows.dataset.list = 'current';
      if (!visible.length) element(rows, 'p', 'ad-wb-empty', copy.noTasks);
      if (selected) this.renderRows(rows, visible, now, copy);
      else {
        for (const { name, collapsed } of data.groups) {
          const group = visible.filter((task) => task.project === name);
          if (!group.length) continue;
          const heading = element(rows, 'h3', 'ad-wb-group');
          const open = groupOpen.get(name) ?? !collapsed;
          const toggle = button(heading, 'ad-wb-group-toggle', undefined, () => {
            groupOpen.set(name, !open);
            this.updateUi();
          }, 'group:' + name);
          element(toggle, 'span', '', this.projectLabel(name) + ' · ' + group.length);
          element(toggle, 'span', 'ad-wb-group-arrow', open ? '▾' : '▸').setAttribute('aria-hidden', 'true');
          toggle.setAttribute('aria-expanded', String(open));
          if (open) this.renderRows(rows, group, now, copy);
        }
      }

      const deliveries = selected ? data.recent.filter((task) => task.project === selected) : data.recent;
      const recent = element(this.root, 'h2', 'ad-wb-heading ad-wb-recent');
      const recentToggle = button(recent, 'ad-wb-recent-toggle', undefined,
        () => this.updateUi({ recentOpen: !this.ui.recentOpen }), 'recent');
      recentToggle.setAttribute('aria-controls', this.recentId);
      recentToggle.setAttribute('aria-expanded', String(recentOpen));
      const recentLabel = element(recentToggle, 'span', 'ad-wb-recent-label');
      element(recentLabel, 'span', '', copy.recent);
      element(recentLabel, 'span', 'ad-wb-recent-count', deliveries.length);
      element(recentToggle, 'span', 'ad-wb-recent-arrow').setAttribute('aria-hidden', 'true');
      const recentRows = element(this.root, 'div', 'ad-wb-rows');
      recentRows.id = this.recentId;
      recentRows.hidden = !recentOpen;
      recentRows.dataset.list = 'recent';
      if (deliveries.length) this.renderRows(recentRows, deliveries.slice(0, RECENT_LIMIT), now, copy);
      else element(recentRows, 'p', 'ad-wb-empty', copy.noRecent);

      if (focus) [...this.root.querySelectorAll('[data-ad-focus]')]
        .find((control) => control.dataset.adFocus === focus)?.focus({ preventScroll: true });
    }
  };
}

module.exports = { AGENTS, element, button, createWorkbenchChild };
