/**
 * 把后端调度器事件绑定到界面：状态、进度、队列、日志、远征倒计时和额度显示。
 *
 * 自动任务的入队、“今日已处理”与每日额度全部由后端调度器负责，
 * 这里不再保存任何待处理任务或额度状态。
 */
import type {
  Scheduler,
  SchedulerStatus,
  SchedulerTask,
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
  beginTaskLogGroup(taskId: string, title: string): void;
  endTaskLogGroup(taskId: string, success: boolean): void;
  onLogicalTaskFinished(logicalId: string, success: boolean, error: string | null): void;
  onQueueFinished(): void;
}

/** 任务轮次日志分组的标题，例如“任务：自动出征·8-5（第 2/5 轮）”。 */
export function taskLogGroupTitle(task: SchedulerTask): string {
  if (task.unlimited || task.totalTimes <= 1) return `任务：${task.name}`;
  const round = Math.min(task.totalTimes, task.totalTimes - task.remainingTimes + 1);
  return `任务：${task.name}（第 ${round}/${task.totalTimes} 轮）`;
}

export class SchedulerBinder {
  /** 当前日志分组对应的物理任务（一轮）。 */
  private loggedTaskId: string | null = null;
  private lastStatus: SchedulerStatus | null = null;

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
      onStatusChange: (status: SchedulerStatus) => {
        // 运行 → 空闲且队列清空时提示“全部完成”（手动停止时队列保留，不提示）。
        if (this.lastStatus === 'running' && status === 'idle' && this.host.scheduler.isCompletelyIdle) {
          this.host.onQueueFinished();
        }
        this.lastStatus = status;
        this.host.renderMain();
      },

      onProgressUpdate: (_taskId, progress) => {
        this.runtime.updateProgress(
          progress.current,
          progress.total,
        );
        this.host.renderMain();
      },

      onTaskCompleted: (taskId, success) => {
        this.runtime.reset();
        if (this.loggedTaskId === taskId) {
          this.host.endTaskLogGroup(taskId, success);
          this.loggedTaskId = null;
        }
        this.host.renderMain();
      },

      onLogicalTaskCompleted: (logicalId, success, error) => {
        this.host.onLogicalTaskFinished(logicalId, success, error ?? null);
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
        this.syncTaskLogGroup();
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

  /** 当前运行的轮次变化时开始新的日志分组（结束由 onTaskCompleted 负责）。 */
  private syncTaskLogGroup(): void {
    const running = this.host.scheduler.currentRunningTask;
    if (!running || running.id === this.loggedTaskId) return;
    this.loggedTaskId = running.id;
    this.host.beginTaskLogGroup(running.id, taskLogGroupTitle(running));
  }

  /** 处理后端 stdout 日志，作为运行状态（演习进度、掉落统计等）的来源。 */
  handleBackendRuntimeLog(message: string): void {
    if (this.runtime.consume(message)) {
      this.host.renderMain();
    }
  }
}
