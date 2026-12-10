/** 追加、筛选并滚动展示运行日志。 */
import type { LogEntryVO } from '../../types/view.js';

/** 每种日志级别对应的 SVG 图标 (16x16) */
import {
  ERROR_ACTION_LABELS,
  type ErrorAction,
} from '../../shared/errorHints.js';

const LOG_ICONS: Record<string, string> = {
  debug:    '<svg class="log-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 1a.5.5 0 0 0-.5.5v1.02a4.5 4.5 0 0 0-1.87 1.16L.94 2.94a.5.5 0 1 0-.38.92l1.2.5A4.5 4.5 0 0 0 1.5 5.5H.5a.5.5 0 0 0 0 1h1.05a4.5 4.5 0 0 0 .55 1.53l-1.16.48a.5.5 0 1 0 .38.92l1.19-.49a4.5 4.5 0 0 0 1.99 1.56v.5a.5.5 0 0 0 1 0v-.16A4.5 4.5 0 0 0 8 11.5a4.5 4.5 0 0 0 2-.44v.44a.5.5 0 0 0 1 0v-.78a4.5 4.5 0 0 0 1.69-1.28l1.19.49a.5.5 0 1 0 .38-.92l-1.16-.48A4.5 4.5 0 0 0 13.5 7h.5a.5.5 0 0 0 0-1h-1a4.5 4.5 0 0 0-.26-1.14l1.2-.5a.5.5 0 1 0-.38-.92l-1.19.74A4.5 4.5 0 0 0 11 2.52V1.5a.5.5 0 0 0-1 0v.68A4.5 4.5 0 0 0 8 1.5a4.5 4.5 0 0 0-2 .68V1.5a.5.5 0 0 0-.5-.5zM8 3a3.5 3.5 0 0 1 3.5 3.5v1A3.5 3.5 0 0 1 8 11a3.5 3.5 0 0 1-3.5-3.5v-1A3.5 3.5 0 0 1 8 3z"/></svg>',
  info:     '<svg class="log-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 1a6 6 0 1 1 0 12A6 6 0 0 1 8 2zm0 3a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zM7 7.5a.5.5 0 0 1 .5-.5h1a.5.5 0 0 1 .5.5v3.5h.5a.5.5 0 0 1 0 1h-2a.5.5 0 0 1 0-1H8V8h-.5a.5.5 0 0 1-.5-.5z"/></svg>',
  warning:  '<svg class="log-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M7.134 1.503a1 1 0 0 1 1.732 0l6 10.392A1 1 0 0 1 14 13.5H2a1 1 0 0 1-.866-1.5l6-10.497zM8 4.5a.5.5 0 0 0-.5.5v3.5a.5.5 0 0 0 1 0V5a.5.5 0 0 0-.5-.5zm0 6a.625.625 0 1 0 0 1.25.625.625 0 0 0 0-1.25z"/></svg>',
  error:    '<svg class="log-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 1a6 6 0 1 1 0 12A6 6 0 0 1 8 2zm2.354 3.146a.5.5 0 0 1 0 .708L8.707 8l1.647 1.646a.5.5 0 0 1-.708.708L8 8.707l-1.646 1.647a.5.5 0 0 1-.708-.708L7.293 8 5.646 6.354a.5.5 0 0 1 .708-.708L8 7.293l1.646-1.647a.5.5 0 0 1 .708 0z"/></svg>',
  critical: '<svg class="log-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 1a6 6 0 1 1 0 12A6 6 0 0 1 8 2zm2.354 3.146a.5.5 0 0 1 0 .708L8.707 8l1.647 1.646a.5.5 0 0 1-.708.708L8 8.707l-1.646 1.647a.5.5 0 0 1-.708-.708L7.293 8 5.646 6.354a.5.5 0 0 1 .708-.708L8 7.293l1.646-1.647a.5.5 0 0 1 .708 0z"/></svg>',
};

export class LogView {
  private logContainer: HTMLElement;

  private logFilterState: Record<string, boolean> = {
    debug: true, info: true, warning: true, error: true, critical: true,
  };
  private logCounts: Record<string, number> = {
    debug: 0, info: 0, warning: 0, error: 0, critical: 0,
  };
  private debugMode = false;

  private static readonly VERBOSE_PATTERNS = [
    '注册表读取跳过', 'adb kill-server', 'adb start-server',
    'taskkill adb', 'Detector', 'cap_method=',
  ];

  /** 日志条目中处理按钮的点击回调（由 MainView 透传给 Controller）。 */
  onAction: ((action: ErrorAction) => void) | null = null;

  /** 当前任务轮次的日志分组；为空时日志直接追加到面板。 */
  private activeGroup: { taskId: string; element: HTMLDetailsElement; body: HTMLElement } | null = null;

  constructor() {
    this.logContainer = document.getElementById('log-container')!;
    this.initLogFilters();
    this.logContainer.addEventListener('click', (event) => {
      const button = (event.target as HTMLElement).closest('.log-action-btn') as HTMLElement | null;
      const action = button?.dataset.action as ErrorAction | undefined;
      if (action) this.onAction?.(action);
    });
  }

  private initLogFilters(): void {
    const container = document.getElementById('log-filters');
    if (!container) return;
    container.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('.log-filter-btn') as HTMLElement | null;
      if (!btn) return;
      const level = btn.dataset.level!;
      const levels = level === 'error' ? ['error', 'critical'] : [level];
      const newState = !this.logFilterState[level];
      levels.forEach(l => this.logFilterState[l] = newState);
      btn.classList.toggle('active', newState);
      this.applyLogFilter();
    });
  }

  setDebugMode(on: boolean): void {
    this.debugMode = on;
    const debugBtn = document.querySelector('.log-filter-btn[data-level="debug"]') as HTMLElement | null;
    if (debugBtn) {
      debugBtn.style.display = on ? '' : 'none';
    }
    if (!on) {
      this.logFilterState.debug = false;
      this.applyLogFilter();
    } else {
      this.logFilterState.debug = true;
      if (debugBtn) debugBtn.classList.add('active');
      this.applyLogFilter();
    }
  }

  private applyLogFilter(): void {
    const entries = this.logContainer.querySelectorAll('.log-entry');
    entries.forEach(el => {
      const lvl = (el as HTMLElement).dataset.level || '';
      el.classList.toggle('log-hidden', !this.logFilterState[lvl]);
    });
  }

  private updateFilterCount(level: string): void {
    const countKey = level === 'critical' ? 'error' : level;
    const el = document.getElementById(`log-count-${countKey}`);
    if (!el) return;
    const sum = countKey === 'error'
      ? this.logCounts.error + this.logCounts.critical
      : this.logCounts[countKey] ?? 0;
    el.textContent = sum > 999 ? '999+' : String(sum);
  }

  private shouldDrop(entry: LogEntryVO): boolean {
    if (this.debugMode) return false;
    if (entry.level === 'debug') return true;
    if (entry.level === 'info' && entry.channel !== 'GUI') {
      const msg = entry.message;
      for (const pat of LogView.VERBOSE_PATTERNS) {
        if (msg.includes(pat)) return true;
      }
    }
    return false;
  }

  appendLog(entry: LogEntryVO): void {
    if (this.shouldDrop(entry)) return;

    // Logger 使用 'warn'，面板的过滤按钮、计数和图标使用 'warning'；
    // 不统一时警告会被隐藏且不计数。
    const level = entry.level === 'warn' ? 'warning' : (entry.level || 'info');
    this.logCounts[level] = (this.logCounts[level] || 0) + 1;
    this.updateFilterCount(level);

    const div = document.createElement('div');
    div.className = `log-entry level-${level}`;
    div.dataset.level = level;
    if (entry.message.startsWith('[UI]')) div.classList.add('log-ui-recognition');
    if (entry.message.includes('迂回')) div.classList.add('log-detour');
    if (entry.message.includes('掉落')) div.classList.add('log-ship-drop');
    if (!this.logFilterState[level]) div.classList.add('log-hidden');

    const icon = LOG_ICONS[level] || LOG_ICONS.info;
    let msgHtml = this.esc(entry.message);
    msgHtml = msgHtml.replace(/评价=(SS|S|A|B|C|D)\b/, (_, g) => {
      const cls = g === 'SS' ? 'grade-ss' : g === 'S' ? 'grade-s' : g === 'A' ? 'grade-a' : 'grade-low';
      return `评价=<span class="log-grade ${cls}">${g}</span>`;
    });
    msgHtml = msgHtml.replace(/MVP[:：]\s*(.+?)(?=\s*[,，|]|$)/, (_match, name) => {
      return `<span class="log-mvp">MVP: ${name}</span>`;
    });
    msgHtml = msgHtml.replace(/掉落[:：]\s*(.+?)(?=\s*$)/, (_match, name) => {
      return `掉落: <span class="log-ship-drop-name">${name}</span>`;
    });

    div.innerHTML =
      `${icon}` +
      `<div class="log-body">` +
        `<div class="log-meta">` +
          `<span class="log-time">${this.esc(entry.time)}</span>` +
          `<span class="log-channel">${this.esc(entry.channel)}</span>` +
        `</div>` +
        `<div class="log-msg">${msgHtml}</div>` +
        (entry.hint ? `<div class="log-hint">${this.esc(entry.hint)}</div>` : '') +
        (entry.actions && entry.actions.length > 0
          ? `<div class="log-actions">${entry.actions.map(action => (
            `<button class="btn btn-small log-action-btn" data-action="${action}">`
            + `${ERROR_ACTION_LABELS[action]}</button>`
          )).join('')}</div>`
          : '') +
      `</div>`;

    (this.activeGroup?.body ?? this.logContainer).appendChild(div);
    if (this.activeGroup) this.updateGroupCount(this.activeGroup.element);
    this.logContainer.scrollTop = this.logContainer.scrollHeight;
    this.trimEntries();
  }

  /**
   * 开始一个任务轮次的日志分组：之后的日志收进可折叠的分组，直到 endTaskGroup。
   * 同一轮重复调用不会新建分组；上一轮未正常结束时先把它标记为已中断。
   */
  beginTaskGroup(taskId: string, title: string): void {
    if (this.activeGroup?.taskId === taskId) return;
    if (this.activeGroup) this.closeGroup(this.activeGroup.element, '已中断', false);
    const element = document.createElement('details');
    element.className = 'log-group running';
    element.open = true;
    element.dataset.taskId = taskId;
    element.innerHTML =
      `<summary class="log-group-summary">`
      + `<span class="log-group-title">${this.esc(title)}</span>`
      + `<span class="log-group-status">进行中</span>`
      + `<span class="log-group-count">0 条</span>`
      + `</summary><div class="log-group-body"></div>`;
    this.logContainer.appendChild(element);
    this.activeGroup = {
      taskId,
      element,
      body: element.querySelector('.log-group-body') as HTMLElement,
    };
    this.logContainer.scrollTop = this.logContainer.scrollHeight;
  }

  /** 结束任务轮次的分组：成功的自动折叠，失败的保持展开便于查看原因。 */
  endTaskGroup(taskId: string, success: boolean): void {
    if (this.activeGroup?.taskId !== taskId) return;
    this.closeGroup(this.activeGroup.element, success ? '成功' : '失败', success);
    this.activeGroup = null;
  }

  private closeGroup(element: HTMLDetailsElement, status: string, collapse: boolean): void {
    element.classList.remove('running');
    element.classList.add(collapse ? 'succeeded' : 'failed');
    const statusEl = element.querySelector('.log-group-status');
    if (statusEl) statusEl.textContent = status;
    if (collapse) element.open = false;
  }

  private updateGroupCount(element: HTMLElement): void {
    const count = element.querySelectorAll('.log-entry').length;
    const countEl = element.querySelector('.log-group-count');
    if (countEl) countEl.textContent = `${count} 条`;
  }

  /** 面板最多保留 500 条日志：从最旧的条目开始删除，删空的分组一并移除。 */
  private trimEntries(): void {
    const entries = this.logContainer.querySelectorAll('.log-entry');
    let excess = entries.length - 500;
    for (let index = 0; excess > 0 && index < entries.length; index += 1, excess -= 1) {
      const entry = entries[index] as HTMLElement;
      const oldLevel = entry.dataset.level || 'info';
      this.logCounts[oldLevel] = Math.max(0, (this.logCounts[oldLevel] || 0) - 1);
      this.updateFilterCount(oldLevel);
      const group = entry.closest('.log-group') as HTMLDetailsElement | null;
      entry.remove();
      if (group) {
        if (group.querySelector('.log-entry')) this.updateGroupCount(group);
        else if (group !== this.activeGroup?.element) group.remove();
      }
    }
  }

  private esc(s: string): string {
    const d = document.createElement('span');
    d.textContent = s;
    return d.innerHTML;
  }
}
