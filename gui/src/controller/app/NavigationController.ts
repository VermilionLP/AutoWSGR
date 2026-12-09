/** 处理主页面导航、标签切换和当前页面状态。 */
import { NavigationView, type NavigationShortcut } from '../../view/main/NavigationView';
import { showConfirm } from '../../view/shared/DialogHelper';

export interface NavigationControllerHost {
  loadFleetPlanner(): Promise<void>;
  ensureDefaultPlan(): Promise<void>;
  loadPlanManagement(): Promise<void>;
  refreshAdbStatus(): Promise<void>;
  refreshShipLibraryStatus(): Promise<void>;
  hasUnsavedConfigChanges(): boolean;
  /** 立即保存设置页尚未自动保存的修改。 */
  flushConfigAutoSave(): Promise<void>;
  startQueue(): void;
  stopTask(): void;
  isTaskRunning(): boolean;
  pickPlanForQueue(): void;
}

export class NavigationController {
  private configLeavePromptOpen = false;
  /** 不在日志页时出现的错误和带处理建议的提示数量。 */
  private unseenLogIssues = 0;

  constructor(
    private readonly host: NavigationControllerHost,
    private readonly view = new NavigationView(),
  ) {}

  bindNavigation(): void {
    this.view.onPageSelected = pageId => void this.switchPage(pageId);
    this.view.onShortcut = shortcut => void this.handleShortcut(shortcut);
  }

  /** 记录一条需要用户注意的日志；正在看日志页时不计数。 */
  noteLogIssue(): void {
    if (this.view.getActivePage() === 'logs') return;
    this.unseenLogIssues += 1;
    this.view.setLogBadge(this.unseenLogIssues);
  }

  private async handleShortcut(shortcut: NavigationShortcut): Promise<void> {
    if (shortcut.kind === 'page') {
      await this.switchPage(shortcut.pageId);
    } else if (shortcut.kind === 'start-queue') {
      this.host.startQueue();
    } else if (shortcut.kind === 'pick-plan') {
      this.host.pickPlanForQueue();
    } else if (shortcut.kind === 'stop-task' && this.host.isTaskRunning()) {
      // Esc 容易误按，停止前确认一次（任务会保留在队列中）。
      if (await showConfirm('停止当前任务', '确定停止当前任务吗？任务会保留在队列中，可以稍后继续。')) {
        this.host.stopTask();
      }
    }
  }

  bindPlanNavigation(): void {
    this.view.onPlanTabSelected = tabId => this.showPlanTab(tabId);
  }

  dispose(): void {
    this.view.dispose();
  }

  showPlanTab(tabId: string): void {
    this.view.showPlanTab(tabId);
    if (tabId === 'fleet') {
      void this.host.loadFleetPlanner();
    } else if (tabId === 'scheme') {
      void this.host.ensureDefaultPlan();
    } else if (tabId === 'manage') {
      void this.host.loadPlanManagement();
    }
  }

  async switchPage(pageId: string, planTab?: string): Promise<void> {
    const leavingConfig = this.view.getActivePage() === 'config' && pageId !== 'config';
    if (leavingConfig) await this.host.flushConfigAutoSave();
    if (leavingConfig && this.host.hasUnsavedConfigChanges()) {
      if (this.configLeavePromptOpen) return;
      this.configLeavePromptOpen = true;
      try {
        const confirmed = await showConfirm(
          '设置没有保存',
          '部分设置没有保存成功（原因见设置页右上角），离开后这些修改会丢失。是否仍然切换页面？',
        );
        if (!confirmed) return;
      } finally {
        this.configLeavePromptOpen = false;
      }
    }

    this.view.showPage(pageId);
    if (pageId === 'logs' && this.unseenLogIssues > 0) {
      this.unseenLogIssues = 0;
      this.view.setLogBadge(0);
    }
    if (pageId === 'plan') {
      if (planTab) this.showPlanTab(planTab);
      const activeTab = this.view.getActivePlanTab();
      if (activeTab === 'fleet') {
        void this.host.loadFleetPlanner();
      }
    }
    if (pageId === 'config') {
      void this.host.refreshAdbStatus();
      void this.host.refreshShipLibraryStatus();
    }
  }
}
