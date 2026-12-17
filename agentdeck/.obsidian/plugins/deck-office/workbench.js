'use strict';

const { INBOX_FILTER_KEY } = require('./graph-layout.js');

const COPY = {
  zh: {
    projects: '项目阵地', current: '当前任务', recent: '近期交付', quiet: '静默项目',
    noTasks: '此筛选下没有当前任务', noRecent: '暂无近期动态',
    ledger: '全部台账', map: '中心 MAP', workflow: '协同规范', hub: '打开项目主页', graph: '在星图中查看项目', clear: '清除项目筛选',
    all: '全部', attention: '待我处理', delivered: '近 7 天交付', decision: '待决策', failed: '复核未通过', pending: '待验收', loading: '正在读取工作台…',
    commandBadge: '命令', handoffBadge: '交接',
    copyHint: '点击复制短号（Shift+点击复制 task_id）',
    copied: '已复制', copyFailed: '未能写入剪贴板',
    status: { in_progress: '进行中', async: '外部运行', open: '待开始', blocked: '阻塞',
      deferred: '暂缓', completed: '待验收', delivered: '已交付', closed: '已结案', cancelled: '已取消' },
  },
  en: {
    projects: 'Projects', current: 'Current Tasks', recent: 'Recent deliveries', quiet: 'Quiet Projects',
    noTasks: 'No current tasks match these filters', noRecent: 'No recent activity',
    ledger: 'All Tasks', map: 'Central MAP', workflow: 'Workflow', hub: 'Open Project Hub', graph: 'Show project in graph', clear: 'Clear project filter',
    all: 'All', attention: 'Needs Attention', delivered: 'Delivered in 7 Days', decision: 'Decision needed', failed: 'Review failed', pending: 'Awaiting acceptance', loading: 'Loading workbench…',
    commandBadge: 'Cmd', handoffBadge: 'Handoff',
    copyHint: 'Click to copy code (Shift+click for task_id)',
    copied: 'Copied', copyFailed: 'Could not write to the clipboard',
    status: { in_progress: 'In Progress', async: 'External', open: 'Not Started', blocked: 'Blocked',
      deferred: 'Deferred', completed: 'Awaiting Review', delivered: 'Delivered', closed: 'Closed', cancelled: 'Cancelled' },
  }
};
const FILTERS = ['all', 'open', 'in_progress', 'async', 'attention'];
const PROJECT_COUNTS = ['open', 'in_progress', 'async', 'attention', 'deferred', 'delivered'];
const STATUS = {
  in_progress: '●', async: '⟳', open: '○', blocked: '▲', deferred: 'Ⅱ', completed: '◷', delivered: '✓', closed: '✓', cancelled: '×',
};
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
        project: '', filter: 'all', groupOpen: new Map(), scope: 'current', listeners: new Set(),
      };
    }

    onload() {
      this.root = element(this.containerEl, 'div', 'ad-workbench');
      element(this.root, 'p', 'ad-wb-empty', (COPY[this.plugin.lang] || COPY.zh).loading);
      this.onUiChange = (append) => {
        if (append && this.appendDeliveries) this.appendDeliveries();
        else this.render();
      };
      const workspace = this.plugin.app?.workspace;
      if (workspace?.on && this.registerEvent) {
        this.registerEvent(workspace.on('active-leaf-change', leaf => {
          if (leaf?.view?.file?.path === this.sourcePath) this.restorePosition();
        }));
      }
      this.ui.listeners.add(this.onUiChange);
      this.unsubscribe = this.plugin.subscribe((snapshot) => {
        if (!snapshot.workbench) return;
        this.lang = snapshot.lang || this.plugin.lang;
        this.data = snapshot.workbench;
        const signature = JSON.stringify([this.lang, Math.floor(Date.now() / 60000), this.data]);
        if (this.signature === signature) return;
        this.signature = signature;
        this.render();
        if (this.root.offsetWidth) this.restorePosition();
      });
    }

    onunload() {
      this.unsubscribe?.();
      this.ui.listeners.delete(this.onUiChange);
      clearTimeout(this.copyTimer);
      this.root?.remove();
    }

    restorePosition() {
      const saved = this.ui.returnPosition;
      if (!saved || saved.path !== this.sourcePath) return;
      const win = this.root.ownerDocument.defaultView;
      win.requestAnimationFrame(() => win.requestAnimationFrame(() => {
        if (!this.root.offsetWidth || saved !== this.ui.returnPosition) return;
        const scroller = this.root.closest('.cm-scroller, .markdown-preview-view');
        if (!scroller) return;
        scroller.scrollTop = saved.top;
        this.ui.returnPosition = null;
      }));
    }

    openLink(target, event) {
      const scroller = this.root.closest?.('.cm-scroller, .markdown-preview-view');
      if (scroller) this.ui.returnPosition = { path: this.sourcePath, top: scroller.scrollTop };
      return this.plugin.app.workspace.openLinkText(target, this.sourcePath,
        event?.ctrlKey || event?.metaKey ? 'tab' : false);
    }

    updateUi(changes) {
      if (changes && 'project' in changes) Object.assign(this.ui, { recentLimit: RECENT_LIMIT, deferredLimit: RECENT_LIMIT, historyLimit: 24 });
      Object.assign(this.ui, changes);
      for (const render of this.ui.listeners) render(changes?.[this.ui.scope + 'Limit'] !== undefined);
    }

    selectFilter(filter, jump = false) {
      // Expand matches only for this filter. Keep the user's normal group state.
      this.updateUi({ scope: 'current', filter, filteredGroups: new Map() });
      if (jump && filter !== 'all') this.revealCurrent();
    }

    revealCurrent() {
      this.revealSection('.ad-wb-current');
      const row = this.root.querySelector('.ad-wb-rows')?.querySelector('.ad-wb-row');
      if (row && !this.root.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        row.animate?.([{ backgroundColor: 'var(--ad-quiet-fill)' }, { backgroundColor: 'transparent' }],
          { delay: 250, duration: 950 });
      }
    }

    chooseProject(name) {
      const project = name === this.ui.project ? '' : name;
      const quiet = project && this.data.projects.find(item => item.name === project)?.quiet;
      this.updateUi({ project, filter: 'all', filteredGroups: new Map(), scope: quiet ? 'recent' : 'current' });
      if (quiet) this.revealSection('.ad-wb-current');
      else if (project) this.revealCurrent();
    }

    revealSection(selector) {
      const reducedMotion = this.root.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      this.root.querySelector(selector)?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
    }

    renderProject(parent, project, quiet, now, copy) {
      const card = element(parent, 'div', quiet ? 'ad-wb-quiet-project' : 'ad-wb-project');
      const label = this.projectLabel(project.name);
      const color = this.plugin.projectColors?.()[project.name];
      if (color && project.name !== INBOX_FILTER_KEY) card.style.setProperty('--ad-project-color', color);
      if (project.name === INBOX_FILTER_KEY) card.classList.add('ad-wb-inbox');
      const main = button(card, 'ad-wb-project-select', undefined,
        () => this.chooseProject(project.name), 'project:' + project.name);
      main.setAttribute('aria-pressed', String(project.name === this.ui.project));
      const top = element(main, 'span', 'ad-wb-project-top');
      if (!quiet) top.dataset.actions = project.hub ? '2' : '1';
      const name = element(top, 'strong', 'ad-wb-project-name', label);
      name.title = label;
      if (quiet) relativeTime(top, project.updated, this.lang, now);
      if (!quiet) {
        const metrics = element(main, 'span', 'ad-wb-project-metrics');
        const footer = element(main, 'span', 'ad-wb-project-footer');
        relativeTime(footer, project.updated, this.lang, now);
        for (const key of PROJECT_COUNTS) {
          const value = project.counts[key];
          if (!value) continue;
          const label = key === 'delivered' ? copy.delivered : copy[key] || copy.status[key];
          if (key === 'delivered') {
            element(footer, 'span', '', label + ' ' + value).dataset.status = key;
          } else {
            const detail = label + ' ' + value;
            element(metrics, 'span', '', detail).dataset.status = key;
          }
        }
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
        const status = task.status === 'completed' && task.review === 'passed'
          ? 'delivered'
          : (task.blocked ? 'blocked' : (task.async && !task.attention ? 'async' : task.status));
        row.dataset.status = status;
        if (task.reason) row.dataset.reason = task.reason;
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
        if (task.reason === 'decision' || task.reason === 'review_failed') {
          badge = [task.reason, task.reason === 'decision' ? copy.decision : copy.failed];
        } else if (status === 'blocked') {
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
        if (status === 'async' && (!badge || badge[0] === 'agent')) {
          const phase = externalLabel(task.externalState, this.lang);
          badge = ['agent', phase || copy.status.async];
        }
        if (task.hasPendingCommands && badge && badge[0] !== 'commands') {
          const cmd = element(row, 'span', 'ad-wb-task-tag', copy.commandBadge + (task.stagedCommands ? ' ' + task.stagedCommands : ''));
          cmd.dataset.kind = 'commands';
        }
        if (badge) {
          const [kind, label] = badge;
          element(row, 'span', 'ad-wb-task-tag', label).dataset.kind = kind;
        }
        if (typeof this.plugin.changeCardStatus === 'function' && this.plugin.cardActions?.statusOptionsForCard) {
          const doc = row.ownerDocument;
          if (status === 'completed') {
            const closeBtn = button(row, 'ad-wb-quick-close', this.lang === 'en' ? 'Close' : '结案', async (event) => {
              event.stopPropagation();
              event.preventDefault();
              closeBtn.disabled = true;
              try {
                await this.plugin.changeCardStatus(task.file, 'closed');
              } catch {
                closeBtn.disabled = false;
              }
            }, 'close:' + rowKey);
            closeBtn.title = this.lang === 'en' ? 'Close manually (closed)' : '人工直接验收结案（closed）';
          }
          const options = this.plugin.cardActions.statusOptionsForCard('task', this.lang);
          if (options.length) {
            const select = doc.createElement('select');
            select.className = 'ad-wb-status-select';
            select.setAttribute('aria-label', this.lang === 'en' ? 'Change card status' : '切换卡片状态');
            select.dataset.adFocus = 'status:' + rowKey;
            for (const opt of options) {
              const optionEl = doc.createElement('option');
              optionEl.value = opt.value;
              optionEl.textContent = opt.label;
              if (opt.value === task.status) optionEl.selected = true;
              select.appendChild(optionEl);
            }
            if (select.options && [...select.options].some(o => o.value === task.status)) select.value = task.status;
            let activeVal = task.status;
            select.addEventListener('click', (event) => event.stopPropagation());
            select.addEventListener('change', async (event) => {
              event.stopPropagation();
              const next = select.value;
              select.disabled = true;
              try {
                const res = await this.plugin.changeCardStatus(task.file, next);
                if (res?.changed) activeVal = res.newStatus;
                else select.value = activeVal;
              } catch {
                select.value = activeVal;
              } finally {
                select.disabled = false;
              }
            });
            row.appendChild(select);
          }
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
      const { project: selected, filter, groupOpen, scope } = this.ui;
      const scroller = this.root.closest?.('.cm-scroller, .markdown-preview-view');
      const previousTop = scroller?.scrollTop;
      const quietScrollLeft = this.root.querySelector('.ad-wb-quiet')?.scrollLeft ?? 0;
      this.root.replaceChildren();
      this.root.dataset.ready = 'true';

      const top = element(this.root, 'div', 'ad-wb-top');
      const metrics = element(top, 'div', 'ad-wb-totals');
      const totals = data.projects.find(project => project.name === selected)?.counts || data.totals;
      if (selected) {
        button(metrics, 'ad-wb-filter ad-wb-selection', this.projectLabel(selected) + ' ×',
          () => this.updateUi({ project: '' }), 'clear-total')
          .setAttribute('aria-label', copy.clear + ' · ' + this.projectLabel(selected));
      }
      for (const key of [...TOTAL_FILTERS, 'delivered']) {
        const toggleFilter = TOTAL_FILTERS.has(key);
        let action;
        if (toggleFilter) {
          action = () => this.selectFilter(scope === 'current' && this.ui.filter === key ? 'all' : key, true);
        } else if (key === 'delivered') {
          action = () => {
            this.updateUi({ scope: 'recent' });
            this.revealSection('.ad-wb-current');
          };
        }
        const item = action
          ? button(metrics, 'ad-wb-total', undefined, action, 'total:' + key)
          : element(metrics, 'span', 'ad-wb-total');
        item.setAttribute('aria-pressed', String(toggleFilter ? scope === 'current' && filter === key : scope === 'recent'));
        item.dataset.status = key;
        element(item, 'strong', '', totals[key] ?? 0);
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
        if (quiet.some(project => project.name !== INBOX_FILTER_KEY)) {
          element(strip, 'span', 'ad-wb-quiet-heading', copy.quiet);
        }
        for (const project of quiet) {
          if (project.name === INBOX_FILTER_KEY && this.lang === 'zh') element(strip, 'span', 'ad-wb-quiet-heading', '收件箱');
          this.renderProject(strip, project, true, now, copy);
        }
        strip.scrollLeft = quietScrollLeft;
      }

      const en = this.lang === 'en';
      const scoped = items => (items || []).filter(t => !selected || t.project === selected);
      const sets = { current: scoped(data.current), deferred: scoped(data.deferred), recent: scoped(data.recent), history: scoped(data.history) };
      const scopes = element(this.root, 'nav', 'ad-wb-heading ad-wb-current ad-wb-scopes');
      scopes.setAttribute('aria-label', en ? 'Task lists' : '任务列表');
      const history = scope === 'history' || scope === 'recent' || scope === 'deferred';
      for (const [key, label] of [['current', copy.current], ['history', en ? 'Deferred & history' : '暂缓与历史']]) {
        const control = button(scopes, 'ad-wb-scope', label, () => this.updateUi({ scope: key }), 'scope:' + key);
        element(control, 'small', '', key === 'history' ? sets.history.length + sets.deferred.length : sets.current.length);
        control.setAttribute('aria-pressed', String(key === 'history' ? history : scope === key));
      }
      const toolbar = element(this.root, 'div', 'ad-wb-toolbar');
      const filters = element(toolbar, 'div', 'ad-wb-filters');
      if (history) {
        for (const [key, label] of [['history', en ? 'All history' : '全部历史'], ['recent', copy.delivered], ['deferred', copy.status.deferred + ' ' + sets.deferred.length]]) {
          const control = button(filters, 'ad-wb-filter', label, () => this.updateUi({ scope: key }), 'filter:' + key);
          control.dataset.status = key === 'recent' ? 'delivered' : key;
          control.setAttribute('aria-pressed', String(scope === key));
        }
      } else if (scope === 'current') for (const key of FILTERS) {
        const control = button(filters, 'ad-wb-filter', copy[key] || copy.status[key],
          () => this.selectFilter(key), 'filter:' + key);
        control.dataset.status = key;
        control.setAttribute('aria-pressed', String(filter === key));
      }
      if (selected) {
        const selectedLabel = this.projectLabel(selected);
        const clear = button(toolbar, 'ad-wb-filter ad-wb-selection', selectedLabel + ' ×', () => {
          this.updateUi({ project: '' });
          this.root.querySelector('[data-ad-focus="scope:current"]')?.focus();
        }, 'clear');
        clear.setAttribute('aria-label', copy.clear + ' · ' + selectedLabel);
      }
      const base = this.lang === 'en' ? 'Tasks.base' : '任务索引.base';
      button(toolbar, 'ad-wb-ledger', copy.ledger, (event) => this.openLink(base + '#' + copy.ledger, event), 'ledger');
      this.appendDeliveries = null;
      if (scope === 'current') {
        const visible = sets.current.filter((task) => {
          if (task.adType === 'project_hub' || task.adType === 'sub_hub') return false;
          if (filter === 'attention') return task.attention;
          return filter === 'all' || task.group === filter;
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
            const expanded = filter === 'all' ? groupOpen : (this.ui.filteredGroups ??= new Map());
            const open = expanded.get(name) ?? (filter !== 'all' || !collapsed);
            const toggle = button(heading, 'ad-wb-group-toggle', undefined, () => {
              expanded.set(name, !open);
              this.updateUi();
            }, 'group:' + name);
            element(toggle, 'span', '', this.projectLabel(name) + ' · ' + group.length);
            element(toggle, 'span', 'ad-wb-group-arrow', open ? '▾' : '▸').setAttribute('aria-hidden', 'true');
            toggle.setAttribute('aria-expanded', String(open));
            if (open) this.renderRows(rows, group, now, copy);
          }
        }

      } else {
        const deliveries = sets[scope];
        const recentRows = element(this.root, 'div', 'ad-wb-rows');
        recentRows.dataset.list = scope;
        let rendered = 0;
        let moreButton;
        this.appendDeliveries = () => {
          const limit = this.ui[scope + 'Limit'] || (scope === 'history' ? 24 : RECENT_LIMIT);
          moreButton?.remove();
          this.renderRows(recentRows, deliveries.slice(rendered, limit), now, copy);
          rendered = limit;
          if (!deliveries.length) element(recentRows, 'p', 'ad-wb-empty', scope === 'recent' ? copy.noRecent : (en ? 'No matching tasks' : '此筛选下暂无任务'));
          if (deliveries.length > limit) {
            const more = this.lang === 'en' ? 'Show more' : '加载更多';
            moreButton = button(recentRows, 'ad-wb-filter', more + ' · ' + limit + '/' + deliveries.length,
              () => {
                this.updateUi({ [scope + 'Limit']: limit + (scope === 'history' ? 24 : RECENT_LIMIT) });
                const nextKey = 'task:' + deliveries[limit].file + ':' + scope;
                [...this.root.querySelectorAll('[data-ad-focus]')]
                  .find(control => control.dataset.adFocus === nextKey)?.focus({ preventScroll: true });
              }, 'more-deliveries');
          }
        };
        this.appendDeliveries();
      }
      if (scroller && previousTop) scroller.scrollTop = previousTop;

      if (focus) [...this.root.querySelectorAll('[data-ad-focus]')]
        .find((control) => control.dataset.adFocus === focus)?.focus({ preventScroll: true });
    }
  };
}

function externalLabel(state, lang) {
  const labels = { queued: ['外部排队','Queued'], polling: ['外部轮询','Polling'], waiting: ['外部等待','Waiting'],
    running: ['外部运行','External'], completed: ['外部完成','Finished'], failed: ['外部失败','Failed'], cancelled: ['外部取消','Cancelled'] };
  return Object.hasOwn(labels, state) ? labels[state][Number(lang === 'en')] : '';
}

const NUMBERED_DIRECTORY_CODE = /^[^-]+-(?:[a-z][a-z0-9]*(?:\.\d+)+|\d+)$/i;

function compareDirectoryRows(a, b) {
  const aNumbered = NUMBERED_DIRECTORY_CODE.test(String(a.code || ''));
  const bNumbered = NUMBERED_DIRECTORY_CODE.test(String(b.code || ''));
  if (aNumbered !== bNumbered) return aNumbered ? -1 : 1;
  return String(a.code || '').localeCompare(String(b.code || ''), 'en', { numeric: true })
    || String(a.path || '').localeCompare(String(b.path || ''), 'en', { numeric: true });
}

// Build one directory from real parent references. A row has exactly one direct owner.
// The returned tree exposes at most one extra level; hub states still read descendants
// beyond that display depth without writing any derived state back to cards.
function directoryModel(hub, notes, workbench, showCancelled = false, retained = []) {
  const { lifecycle } = require('../../../.agentdeck/lifecycle.cjs');
  const key = value => typeof value === 'string'
    ? value.trim().replace(/^\[\[|\]\]$/g, '').split(/[|#]/)[0].replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.md$/i, '').toLowerCase() : '';
  const refs = new Map();
  const keep = new Set(retained);
  const cards = [];
  const states = new Map();
  for (const group of ['history', 'deferred', 'current']) {
    for (const task of workbench?.[group] || []) if (task.file) states.set(task.file, {task, group});
  }
  for (const {note, meta} of notes) {
    if (!meta?.code || meta.ad_type === 'project_hub' || (hub.project && meta.project && meta.project !== hub.project)) continue;
    const code = String(meta.code);
    const title = String(meta.title || note.basename || code);
    const short = code.slice(code.indexOf('-') + 1);
    const prefix = [code, short].find(id => title.toLowerCase().startsWith(id.toLowerCase() + ' '));
    const row = {code, path:note.path, title:prefix ? title.slice(prefix.length).trim() : title,
      coordinator:meta.ad_type === 'sub_hub', parent:key(meta.parent)};
    if (row.coordinator) {
      row.retained = keep.has(meta.task_id || note.path);
      row.storedArchived = meta.status === 'archived';
    } else {
      const state = states.get(note.path);
      const task = state?.task;
      const life = lifecycle({status:task?.status || meta.status, reviewStatus:task?.review || meta.review_status,
        needsDecision:task?.needsDecision ?? [true, "true"].includes(meta.needs_decision)});
      row.reason = task?.reason || life.reason;
      row.group = life.status === 'cancelled' ? 'cancelled'
        : state?.group === 'current' ? task.group || life.group : state?.group || life.group;
      row.status = life.status;
      if (task?.title) row.title = task.title;
    }
    cards.push(row);
    for (const ref of [meta.aliases, meta.legacy_paths].flat()) {
      if (key(ref) && !refs.has(key(ref))) refs.set(key(ref), row);
    }
    for (const ref of [code, meta.task_id, note.basename, note.path]) if (key(ref)) refs.set(key(ref), row);
  }

  const childrenByRow = new Map();
  for (const row of cards) {
    if (!row.parent) continue;
    const parentRow = refs.get(row.parent);
    if (!parentRow) continue;
    const children = childrenByRow.get(parentRow) ?? [];
    children.push(row);
    childrenByRow.set(parentRow, children);
  }

  // Activity is a view projection. Never rewrite a coordinator's stored status.
  // A new empty hub or an explicit planning override keeps its entire path visible.
  const activeGroups = new Set(['active','open','in_progress','async','attention','excluded']);
  const hubGroups = new Map();
  const computeHubGroup = (row, visiting = new Set()) => {
    if (hubGroups.has(row)) return hubGroups.get(row);
    if (visiting.has(row)) return 'archived';
    visiting.add(row);
    const children = childrenByRow.get(row) || [];
    let group;
    if (row.retained) {
      group = 'active';
    } else if (!children.length) {
      group = row.storedArchived ? 'archived' : 'active';
    } else {
      let active = false;
      let deferred = false;
      for (const child of children) {
        const childGroup = child.coordinator ? computeHubGroup(child, visiting) : child.group;
        if (activeGroups.has(childGroup)) active = true;
        else if (childGroup === 'deferred') deferred = true;
        if (active) break;
      }
      group = active ? 'active' : deferred ? 'deferred' : 'archived';
    }
    visiting.delete(row);
    hubGroups.set(row, group);
    return group;
  };
  for (const row of cards) if (row.coordinator) row.group = computeHubGroup(row);

  const root = hub.ad_type === 'project_hub';
  const owner = refs.get(key(hub.code));
  const direct = cards.filter(r => root ? !r.parent : owner && r !== owner && refs.get(r.parent) === owner);
  const visible = row => !(row.group === 'cancelled' && !showCancelled);
  const visibleChildren = row => (childrenByRow.get(row) || []).filter(visible).sort(compareDirectoryRows);
  const toDisplayRow = (row, depth) => {
    const out = {code:row.code, path:row.path, title:row.title, coordinator:row.coordinator,
      parent:row.parent, group:row.group};
    if (row.coordinator) out.retained = row.retained;
    else { out.status = row.status; out.reason = row.reason; }
    if (depth === 0) {
      const children = visibleChildren(row);
      if (children.length) out.children = children.map(child => toDisplayRow(child, 1));
    }
    return out;
  };
  return { rows: direct.filter(visible).sort(compareDirectoryRows).map(row => toDisplayRow(row, 0)) };
}

function directoryRowLabel(row, labels, en) {
  if (row.reason === 'blocked') return en ? 'Blocked' : '阻塞';
  if (row.reason === 'handoff') return en ? 'Handoff' : '待交接';
  if (row.reason === 'review_failed') return en ? 'Review failed' : '复核未通过';
  if (row.reason === 'decision') return en ? 'Decision needed' : '待决策';
  if (row.reason === 'acceptance') return en ? 'Review' : '待验收';
  return labels[row.group] || (row.coordinator ? (en ? 'Hub' : '统筹') : (en ? 'Task' : '执行'));
}

function rowIdentity(row) {
  return String(row.path || row.code || '');
}

function setDirectoryHidden(container, hidden) {
  container.hidden = hidden;
  if (hidden) container.setAttribute?.('hidden', '');
  else container.removeAttribute?.('hidden');
}

// Render only direct rows, and at most one nested level for rows that have visible children.
// The shared expanded set lets a data refresh or a remounted view restore open branches.
function renderDirectory(root, model, options = {}) {
  const doc = root.ownerDocument;
  if (!doc?.createElement) return;
  const rows = Array.isArray(model) ? model : model?.rows || [];
  const expanded = options.expanded ?? new Set();
  const en = Boolean(options.en);
  const labels = options.labels || {};
  const openLink = options.openLink;
  root.replaceChildren();
  // Include collapsed children. The grid uses the same monospace metrics as its chips.
  let columns = 8;
  for (const row of rows) {
    for (const entry of [row, ...(row.children || [])]) columns = Math.max(columns, entry.code?.length || 0);
  }
  root.style.setProperty('--ad-dir-columns', String(Math.min(columns, 22)));
  const renderRow = (parent, row, nested) => {
    const line = element(parent, 'div', 'ad-directory-line' + (nested ? ' is-nested' : ''));
    line.dataset.group = row.group;
    line.dataset.status = row.status === 'completed' && row.group === 'history' ? 'delivered' : row.status || row.group;
    if (row.reason) line.dataset.reason = row.reason;
    if (row.coordinator) line.dataset.coordinator = 'true';
    const text = directoryRowLabel(row, labels, en);
    const children = !nested && Array.isArray(row.children) ? row.children : [];
    const key = rowIdentity(row);
    const open = children.length > 0 && expanded.has(key);
    let childContainer;
    const arrow = element(line, 'span', 'ad-directory-arrow');
    if (children.length) {
      const toggle = element(arrow, 'button', 'ad-directory-toggle');
      toggle.type = 'button';
      toggle.textContent = open ? '▾' : '▸';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', (en ? 'Toggle children of ' : '展开或收起 ') + (row.code || row.title));
      toggle.addEventListener('click', event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        const next = !expanded.has(key);
        if (next) expanded.add(key);
        else expanded.delete(key);
        toggle.textContent = next ? '▾' : '▸';
        toggle.setAttribute('aria-expanded', String(next));
        if (childContainer) setDirectoryHidden(childContainer, !next);
      });
    } else {
      arrow.setAttribute('aria-hidden', 'true');
    }
    element(line, 'span', 'ad-directory-label', text).title = text;
    if (row.code) {
      const chip = element(line, 'span', 'ad-code');
      const suffix = row.code.match(/(?:\.[^.]+){1,2}$/)?.[0] || row.code.slice(-4);
      const split = row.code.length - Math.min(7, suffix.length);
      element(chip, 'span', 'ad-code-prefix', row.code.slice(0, split));
      element(chip, 'span', 'ad-code-tail', row.code.slice(split));
      chip.dataset.adCopy = row.code;
      chip.tabIndex = 0;
      chip.setAttribute('role', 'button');
      chip.title = (en ? 'Copy ' : '复制 ') + row.code;
    }
    const link = element(line, 'a', 'internal-link', row.title || row.code || '');
    link.dataset.href = row.path;
    link.href = row.path;
    link.title = row.title || row.code || '';
    link.addEventListener('click', event => {
      event.preventDefault?.();
      event.stopPropagation?.();
      openLink?.(row.path, event);
    });
    if (children.length) {
      childContainer = element(parent, 'div', 'ad-directory-children');
      setDirectoryHidden(childContainer, !open);
      for (const child of children) renderRow(childContainer, child, true);
    }
  };
  for (const row of rows) renderRow(root, row, false);
  if (!rows.length) element(root, 'span', 'ad-directory-label', en ? 'No visible children' : '暂无可见子卡');
  return rows;
}

module.exports = { directoryModel, renderDirectory, writeClipboard, AGENTS, element, button, createWorkbenchChild };
