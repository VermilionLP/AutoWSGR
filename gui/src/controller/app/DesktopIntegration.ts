/**
 * 系统托盘与通知：把调度状态同步到托盘，把托盘命令转给调度客户端，
 * 在逻辑任务结束或队列跑完时请求系统通知（主进程只在窗口不在前台时弹出）。
 */
import type { DesktopGateway } from '../../adapter/IpcAdapter';
import type { Scheduler } from '../../model/scheduler';
import type { TrayStatus } from '../../types/ipc';

export interface DesktopIntegrationHost {
  readonly scheduler: Scheduler;
  isConnected(): boolean;
  startQueue(): void;
  stopTask(): void;
}

export class DesktopIntegration {
  private lastStatusKey = '';
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly host: DesktopIntegrationHost,
    private readonly gateway: DesktopGateway | undefined,
  ) {}

  bind(): void {
    // 测试或旧 preload 中可能没有托盘能力，此时托盘集成整体不启用。
    if (this.unsubscribe || !this.gateway?.onTrayCommand) return;
    this.unsubscribe = this.gateway.onTrayCommand(command => {
      if (command === 'start') this.host.startQueue();
      else if (command === 'stop') this.host.stopTask();
    });
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** 状态没变时不发送，renderMain 可以随意调用。 */
  syncStatus(): void {
    if (!this.gateway?.updateTrayStatus) return;
    const scheduler = this.host.scheduler;
    const running = scheduler.currentRunningTask;
    const status: TrayStatus = {
      running: Boolean(running),
      currentTask: running?.name ?? '',
      remaining: scheduler.taskQueue.length + (running ? 1 : 0),
      connected: this.host.isConnected(),
    };
    const key = JSON.stringify(status);
    if (key === this.lastStatusKey) return;
    this.lastStatusKey = key;
    this.gateway.updateTrayStatus(status);
  }

  notifyLogicalTaskFinished(logicalId: string, success: boolean, error: string | null): void {
    const name = this.host.scheduler.logicalTaskName(logicalId) ?? '任务';
    this.notify(
      success ? `${name} 已完成` : `${name} 失败`,
      success ? '全部轮次执行完毕。' : (error ?? '请打开 AutoWSGR 查看日志。'),
    );
  }

  notifyQueueFinished(): void {
    this.notify('任务队列已全部完成', 'AutoWSGR 当前空闲。');
  }

  private notify(title: string, body: string): void {
    if (!this.gateway?.showNotification) return;
    void this.gateway.showNotification({ title, body }).catch(() => undefined);
  }
}
