/** 全局快捷键对应的用户意图。 */
export type NavigationShortcut =
  | { kind: 'page'; pageId: string }
  | { kind: 'start-queue' }
  | { kind: 'stop-task' }
  | { kind: 'pick-plan' };

const PAGE_SHORTCUTS: Record<string, string> = { '1': 'main', '2': 'plan', '3': 'logs', '4': 'config' };

/** 焦点在输入控件或有弹窗打开时，不响应会改变任务状态的快捷键。 */
function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  return element.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName);
}

function isModalOpen(): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>('.modal-overlay'))
    .some(overlay => getComputedStyle(overlay).display !== 'none');
}

/** 解析键盘事件为快捷键；不是快捷键时返回 null。 */
export function shortcutForKey(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'target'>,
  modalOpen: boolean,
): NavigationShortcut | null {
  const ctrl = event.ctrlKey || event.metaKey;
  if (event.altKey || modalOpen) return null;
  if (ctrl && !event.shiftKey && PAGE_SHORTCUTS[event.key]) {
    return { kind: 'page', pageId: PAGE_SHORTCUTS[event.key] };
  }
  if (ctrl && event.key === 'Enter') return { kind: 'start-queue' };
  if (ctrl && (event.key === 'k' || event.key === 'K')) return { kind: 'pick-plan' };
  if (!ctrl && !event.shiftKey && event.key === 'Escape' && !isTypingTarget(event.target)) {
    return { kind: 'stop-task' };
  }
  return null;
}

/** 管理主导航和计划子标签的 DOM 状态与用户意图。 */
export class NavigationView {
  private readonly navTabs: HTMLElement | null;
  private readonly navIndicator: HTMLElement | null;
  private readonly navResizeObserver: ResizeObserver | null;
  private readonly eventController = new AbortController();
  private readyAnimationFrame: number | null = null;
  private disposed = false;

  onPageSelected?: (pageId: string) => void;
  onPlanTabSelected?: (tabId: string) => void;
  onShortcut?: (shortcut: NavigationShortcut) => void;

  constructor() {
    this.navTabs = document.querySelector<HTMLElement>('.nav-tabs');
    this.navIndicator = this.navTabs?.querySelector<HTMLElement>(
      '.nav-tab-indicator',
    ) ?? null;

    document.querySelectorAll<HTMLElement>('.nav-tab').forEach((tab) => {
      tab.addEventListener(
        'click',
        () => {
          const pageId = tab.dataset['page'];
          if (pageId) this.onPageSelected?.(pageId);
        },
        { signal: this.eventController.signal },
      );
    });
    document.querySelectorAll<HTMLElement>('[data-plan-tab]').forEach(
      (tab) => {
        tab.addEventListener(
          'click',
          () => {
            const tabId = tab.dataset['planTab'];
            if (tabId) this.onPlanTabSelected?.(tabId);
          },
          { signal: this.eventController.signal },
        );
      },
    );

    document.addEventListener(
      'keydown',
      (event) => {
        const shortcut = shortcutForKey(event, isModalOpen());
        if (!shortcut) return;
        event.preventDefault();
        this.onShortcut?.(shortcut);
      },
      { signal: this.eventController.signal },
    );

    this.updateNavigationIndicator();
    this.readyAnimationFrame = requestAnimationFrame(() => {
      this.readyAnimationFrame = null;
      if (this.disposed) return;
      this.navIndicator?.classList.add('is-ready');
    });

    if (this.navTabs) {
      this.navResizeObserver = new ResizeObserver(
        () => this.updateNavigationIndicator(),
      );
      this.navResizeObserver.observe(this.navTabs);
    } else {
      this.navResizeObserver = null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.eventController.abort();
    this.navResizeObserver?.disconnect();
    if (this.readyAnimationFrame !== null) {
      cancelAnimationFrame(this.readyAnimationFrame);
      this.readyAnimationFrame = null;
    }
  }

  showPage(pageId: string): void {
    document.querySelectorAll<HTMLElement>('.nav-tab').forEach((tab) => {
      tab.classList.toggle('active', tab.dataset['page'] === pageId);
    });
    this.updateNavigationIndicator();
    document.querySelectorAll<HTMLElement>('.page').forEach((page) => {
      page.classList.toggle('active', page.id === `page-${pageId}`);
    });
  }

  showPlanTab(tabId: string): void {
    document.querySelectorAll<HTMLElement>('[data-plan-tab]').forEach(
      (tab) => {
        const active = tab.dataset['planTab'] === tabId;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
      },
    );
    document.querySelectorAll<HTMLElement>('[data-plan-panel]').forEach(
      (panel) => {
        const active = panel.dataset['planPanel'] === tabId;
        panel.classList.toggle('active', active);
        panel.hidden = !active;
      },
    );
  }

  /** 日志页标签上的未读问题数；0 时隐藏。 */
  setLogBadge(count: number): void {
    const badge = document.getElementById('nav-log-badge');
    if (!badge) return;
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.hidden = count === 0;
  }

  getActivePlanTab(): string {
    return document.querySelector<HTMLElement>('[data-plan-tab].active')
      ?.dataset['planTab'] ?? 'fleet';
  }

  getActivePage(): string {
    return document.querySelector<HTMLElement>('.nav-tab.active')
      ?.dataset['page'] ?? 'main';
  }

  private updateNavigationIndicator(): void {
    const activeTab = this.navTabs?.querySelector<HTMLElement>(
      '.nav-tab.active',
    );
    if (!activeTab || !this.navIndicator) return;

    this.navIndicator.style.width = `${activeTab.offsetWidth}px`;
    this.navIndicator.style.transform = (
      `translate3d(${activeTab.offsetLeft}px, 0, 0)`
    );
  }
}
