/**
 * 把后端调度器事件绑定到界面：状态、进度、队列、日志、远征倒计时和额度显示。
 *
 * 自动任务的入队、“今日已处理”与每日额度全部由后端调度器负责，
 * 这里不再保存任何待处理任务或额度状态。
 */
import type {
  Scheduler,
  SchedulerStatus,
} from '../../model/scheduler';
import type { ApiClient } from '../../model/ApiClient';
import { Logger } from '../../utils/Logger';
import {
  SchedulerRuntimeTracker,
  type SchedulerRuntimeSnapshot,
} from './SchedulerRuntimeTracker';

export interface SchedulerBinderHost {
  readonly scheduler: Scheduler;
  readonly api: ApiClient;
  renderMain(): void;
  refreshNormalFightRemaining(): void;
  updateOpsAvailability(connected: boolean): void;
  updateExpeditionTimer(text: string): void;
}

export class SchedulerBinder {
  constructor(
    private readonly host: SchedulerBinderHost,
    private readonly runtime = new SchedulerRuntimeTracker(
      host.scheduler,
      host.renderMain,
    ),
  ) {}

  get runtimeState(): SchedulerRuntimeSnapshot {
    return this.runtime.snapshot;
  }

  resetRuntimeState(): void {
    this.runtime.reset();
  }

  /** 在 Renderer 卸载时释放运行状态监听。 */
  dispose(): void {
    this.runtime.dispose();
  }

  /** 绑定 Scheduler 回调 */
  bindSchedulerCallbacks(): void {
    this.host.scheduler.setCallbacks({
      onStatusChange: (_status: SchedulerStatus) => {
        this.host.renderMain();
      },

      onProgressUpdate: (_taskId, progress) => {
        this.runtime.updateProgress(
          progress.current,
          progress.total,
        );
        this.host.renderMain();
      },

      onTaskCompleted: () => {
        this.runtime.reset();
        this.host.renderMain();
      },

      onLogicalTaskCompleted: () => {
        this.runtime.reset();
        this.host.renderMain();
      },

      onLogicalTaskCanceled: () => {
        if (!this.host.scheduler.currentRunningTask) {
          this.runtime.reset();
        }
        this.host.renderMain();
      },

      onLog: (msg) => {
        const changed = this.runtime.consume(msg.message);
        if (changed) this.host.renderMain();
        Logger.logLevel(msg.level.toLowerCase(), msg.message, msg.channel);
      },

      onQueueChange: () => {
        this.host.renderMain();
      },

      onQuotaChange: () => {
        this.host.refreshNormalFightRemaining();
      },

      onErrorNotice: (notice, level) => {
        Logger.notice(level, notice, 'scheduler');
      },

      onConnectionChange: (connected) => {
        this.runtime.setConnection(connected);
        this.host.updateOpsAvailability(connected);
        if (connected) {
          this.host.api.health().then(res => {
            if (res.success && res.data) {
              const uptime = Math.floor(res.data.uptime_seconds);
              Logger.debug(`后端健康检查: 运行 ${uptime}s, 模拟器${res.data.emulator_connected ? '已连接' : '未连接'}`);
            }
          }).catch(() => {});
        }
        this.host.renderMain();
      },

      onExpeditionTimerTick: (seconds) => {
        this.host.updateExpeditionTimer(
          this.runtime.updateExpeditionTimer(seconds),
        );
      },
    });
  }

  /** 处理后端 stdout 日志，作为运行状态（演习进度、掉落统计等）的来源。 */
  handleBackendRuntimeLog(message: string): void {
    if (this.runtime.consume(message)) {
      this.host.renderMain();
    }
  }
}
