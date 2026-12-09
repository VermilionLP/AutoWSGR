/**
 * Scheduler —— 后端调度器的客户端 (Model 层)。
 *
 * 调度规则（优先级、单轮拆分、重试、轮次间隔、停止条件、远征、Cron、每日额度）全部由
 * 后端 `autowsgr/scheduler/service` 执行，后端是唯一的调度所有者，见
 * docs/architecture/backend-scheduler.md。本类只做三件事：
 *
 * 1. 把用户意图转成 `/api/scheduler/*` 请求（入队按调用顺序串行发送，保证批量入队顺序）；
 * 2. 订阅 `/ws/events`，用后端快照和增量事件维护只读的本地视图；
 * 3. 把事件转换为原有的 SchedulerCallbacks，使 Controller 与 View 不需要感知传输方式。
 *
 * 断线重连后后端会先推送完整快照，本地视图随之整体替换，GUI 不持有第二份任务状态。
 */
import { ApiClient } from '../ApiClient';
import type { TaskRequest } from '../../types/api.js';
import type {
  BattleResultGrade,
  NormalFightTaskConfig,
  StopCondition,
} from '../../types/model.js';
import {
  TaskPriority,
  type SchedulerCallbacks,
  type SchedulerStatus,
  type SchedulerTask,
  type SchedulerTaskType,
  type SchedulerWaitingTask,
} from '../../types/scheduler';
import type {
  QuotaSnapshot,
  SchedulerAddTaskRequest,
  SchedulerEvent,
  SchedulerSnapshot,
  SchedulerTaskView,
  WaitingTaskView,
} from '../../types/schedulerApi.js';
import {
  normalFightDailyLimit,
  normalFightTaskKey,
  uniqueNormalFightTasks,
} from '../../shared/normalFightQuota.js';
import { Logger } from '../../utils/Logger';
import {
  actionsForCode,
  noticeFromResponse,
  type ErrorNotice,
} from '../../shared/errorHints.js';

/** 把后端任务视图转换为 GUI 既有的 SchedulerTask 形状。 */
export function toSchedulerTask(view: SchedulerTaskView): SchedulerTask {
  return {
    id: view.id,
    logicalId: view.logical_id,
    name: view.name,
    type: view.type as SchedulerTaskType,
    priority: view.priority as TaskPriority,
    request: view.request as unknown as SchedulerTask['request'],
    remainingTimes: view.remaining_times,
    totalTimes: view.total_times,
    unlimited: view.unlimited,
    backendTaskId: view.backend_task_id ?? undefined,
    stopCondition: view.stop_condition
      ? {
          loot_count_ge: view.stop_condition.loot_count_ge ?? undefined,
          ship_count_ge: view.stop_condition.ship_count_ge ?? undefined,
        }
      : undefined,
    maxRetries: view.max_retries,
    retryCount: view.retry_count,
    forceRetry: view.force_retry,
    allowPolling: view.allow_polling,
    endpointNodes: view.endpoint_nodes ?? undefined,
    endpointResult: view.endpoint_result ?? undefined,
    sortKey: view.sort_key ?? undefined,
  };
}

function toWaitingTask(view: WaitingTaskView): SchedulerWaitingTask {
  return {
    task: toSchedulerTask(view.task),
    reason: view.reason,
    readyAt: Math.round(view.ready_at * 1000),
  };
}

/**
 * 提取后端拒绝原因：ApiResponse 的 error / message，或 FastAPI 错误体的 detail
 * （HTTPException 为字符串，校验错误为 [{loc, msg}] 列表）。
 */
export function describeFailure(response: unknown, fallback = '后端拒绝请求'): string {
  const body = (response ?? {}) as {
    error?: unknown;
    message?: unknown;
    detail?: unknown;
  };
  if (typeof body.error === 'string' && body.error) return body.error;
  if (typeof body.message === 'string' && body.message) return body.message;
  if (typeof body.detail === 'string' && body.detail) return body.detail;
  if (Array.isArray(body.detail)) {
    const parts = body.detail
      .map(item => (item && typeof item === 'object' && 'msg' in item ? String(item.msg) : ''))
      .filter(Boolean);
    if (parts.length > 0) return parts.join('; ');
  }
  return fallback;
}

export class Scheduler {
  private callbacks: SchedulerCallbacks = {};
  private _status: SchedulerStatus = 'not_connected';
  private _paused = false;
  private systemActive = false;
  private connected = false;
  private currentTask: SchedulerTask | null = null;
  private queue: SchedulerTask[] = [];
  private waiting: SchedulerWaitingTask[] = [];
  private completelyIdle = false;
  private quotas: QuotaSnapshot | null = null;
  /** 最近一次系统启动失败的原因（带错误码时用于提示和处理按钮）。 */
  private _lastStartError: ErrorNotice | null = null;
  /** 逻辑任务名称，用于任务失败提示（失败事件只带 logical_id）。 */
  private readonly logicalNames = new Map<string, string>();
  /** 入队请求串行发送，保证同一批任务在后端的顺序与调用顺序一致。 */
  private commandChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly api: ApiClient) {
    this.api.setCallbacks({
      onSchedulerEvent: event => this.handleEvent(event),
      onWsStatusChange: connected => this.handleConnectionChange(connected),
    });
  }

  // ── 只读视图 ──

  setCallbacks(cb: SchedulerCallbacks): void {
    this.callbacks = cb;
  }

  get status(): SchedulerStatus {
    return this._status;
  }

  /** 手动停止后队列保持暂停，直到再次开始。 */
  get paused(): boolean {
    return this._paused;
  }

  get currentRunningTask(): SchedulerTask | null {
    return this.currentTask;
  }

  get taskQueue(): ReadonlyArray<SchedulerTask> {
    return this.queue;
  }

  get waitingTaskList(): ReadonlyArray<SchedulerWaitingTask> {
    return this.waiting;
  }

  /** 当前无运行、排队或等待中的任务（由后端判定）。 */
  get isCompletelyIdle(): boolean {
    return this.completelyIdle;
  }

  /** 逻辑任务的显示名（用于完成/失败通知）；未知时为 null。 */
  logicalTaskName(logicalId: string): string | null {
    return this.logicalNames.get(logicalId) ?? null;
  }

  /** 按物理任务 ID 查找运行中、排队中或等待中的任务。 */
  findTask(taskId: string): SchedulerTask | null {
    if (this.currentTask?.id === taskId) return this.currentTask;
    return this.queue.find(task => task.id === taskId)
      ?? this.waiting.find(item => item.task.id === taskId)?.task
      ?? null;
  }

  /** 自动出征某个计划今日剩余可执行次数（额度由后端按本机日期统计）。 */
  normalFightRemaining(task: NormalFightTaskConfig): number {
    const completed = this.quotas?.normal_fight_completed?.[normalFightTaskKey(task)] ?? 0;
    return Math.max(0, normalFightDailyLimit(task.times) - completed);
  }

  /** 去重后的自动出征计划今日剩余次数总和。 */
  normalFightTotalRemaining(tasks: readonly NormalFightTaskConfig[]): number {
    return uniqueNormalFightTasks(tasks)
      .reduce((total, task) => total + this.normalFightRemaining(task), 0);
  }

  // ── 系统生命周期 ──

  /** 最近一次系统启动失败的原因；成功启动后为 null。 */
  get lastStartError(): ErrorNotice | null {
    return this._lastStartError;
  }

  /** 启动系统 (连接模拟器 + 启动游戏)，成功后订阅调度器事件。 */
  async start(configPath?: string): Promise<boolean> {
    const resp = await this.api.systemStart(configPath, 300_000);
    if (!resp.success) {
      this._lastStartError = noticeFromResponse(resp, '系统启动失败') ?? {
        code: 'UNKNOWN',
        message: describeFailure(resp, '系统启动失败'),
        hint: null,
        actions: actionsForCode('UNKNOWN'),
      };
      return false;
    }
    this._lastStartError = null;
    this.attach();
    return true;
  }

  /** HTTP 超时但后端实际已就绪时，直接订阅事件并拉取快照。 */
  recoverAfterTimeout(): void {
    this.attach();
  }

  /** 仅检查后端是否可达 (不触发 system start) */
  async ping(): Promise<boolean> {
    try {
      const resp = await this.api.systemStatus();
      return resp.success;
    } catch {
      return false;
    }
  }

  /** 检查后端系统是否已经完成模拟器连接。 */
  async isSystemReady(): Promise<boolean> {
    try {
      const resp = await this.api.systemStatus();
      return resp.success && resp.data?.emulator_connected === true;
    } catch {
      return false;
    }
  }

  // ── 用户意图 ──

  /**
   * 加入一个逻辑任务（不自动开始消费）。单轮拆分、优先级插入等规则由后端执行。
   * 请求按调用顺序串行发送；失败时记录日志，不抛出。
   */
  addTask(
    name: string,
    _type: SchedulerTaskType,
    request: TaskRequest,
    priority: TaskPriority = TaskPriority.USER_TASK,
    times: number = 1,
    stopCondition?: StopCondition,
    // 以下四个参数保留原有位置以兼容调用方；泡澡轮换从未接入生产调用，后端不支持。
    _bathRepairConfig?: unknown,
    _fleetId?: number,
    _fleetPresets?: unknown,
    _currentPresetIndex?: number,
    forceRetry?: boolean,
    allowPolling?: boolean,
    endpointNodes?: string[],
    endpointResult?: BattleResultGrade,
    sortKey?: number,
  ): void {
    const unlimited = !Number.isFinite(times);
    const body: SchedulerAddTaskRequest = {
      name,
      request: request as SchedulerAddTaskRequest['request'],
      priority,
      times: unlimited ? 1 : Math.max(1, Math.trunc(times)),
      unlimited,
      stop_condition: stopCondition ?? null,
      force_retry: forceRetry === true,
      allow_polling: allowPolling === true,
      endpoint_nodes: endpointNodes ?? null,
      endpoint_result: endpointResult ?? null,
      sort_key: sortKey ?? null,
    };
    this.enqueueCommand(`加入任务「${name}」`, () => this.api.schedulerAddTask(body));
  }

  /** 开始或恢复消费队列（在已排队的入队请求之后发送）。 */
  startConsuming(): void {
    this.enqueueCommand('开始执行队列', () => this.api.schedulerStart());
  }

  /** 移除排队或等待中的任务（不能移除正在运行的任务）。 */
  removeTask(taskId: string): boolean {
    const exists = this.queue.some(task => task.id === taskId)
      || this.waiting.some(item => item.task.id === taskId);
    if (!exists) return false;
    this.enqueueCommand('删除任务', () => this.api.schedulerRemoveTask(taskId));
    return true;
  }

  /** 手动停止当前任务；后端确认 worker 退出后把当前轮放回队列并保持暂停。 */
  async stopRunning(): Promise<void> {
    Logger.debug(
      `stopRunning: currentTask=${this.currentTask?.name ?? 'null'} queueLen=${this.queue.length}`,
      'scheduler',
    );
    await this.commandChain;
    const response = await this.api.schedulerStop();
    if (!response.success) {
      throw new Error(describeFailure(response, '后端拒绝停止任务'));
    }
    if (response.data) this.applySnapshot(response.data);
  }

  /** 清空就绪与等待中的任务（不影响正在运行的任务）。 */
  clearQueue(): void {
    this.enqueueCommand('清空队列', () => this.api.schedulerClear());
  }

  /** 调整就绪队列顺序；本地视图先行更新，随后以后端返回为准。 */
  moveTask(fromIndex: number, toIndex: number): void {
    if (
      fromIndex < 0 || toIndex < 0
      || fromIndex >= this.queue.length || toIndex >= this.queue.length
    ) return;
    const [moved] = this.queue.splice(fromIndex, 1);
    this.queue.splice(toIndex, 0, moved);
    this.notifyQueueChange();
    this.enqueueCommand('调整队列顺序', async () => {
      const response = await this.api.schedulerMoveTask(fromIndex, toIndex);
      if (response.success && response.data) this.applySnapshot(response.data);
      return response;
    });
  }

  notifyQueueChange(): void {
    this.callbacks.onQueueChange?.(this.queue);
  }

  /**
   * 后端可达后立即订阅事件并拉取快照（不依赖模拟器连接），
   * 使系统启动前加入的任务也能显示在队列中。可重复调用。
   */
  connect(): void {
    this.api.connectWebSockets();
    void this.refreshSnapshot();
  }

  // ── 内部 ──

  private attach(): void {
    this.systemActive = true;
    this.connect();
  }

  private async refreshSnapshot(): Promise<void> {
    try {
      const response = await this.api.schedulerSnapshot();
      if (response.success && response.data) this.applySnapshot(response.data);
    } catch (error) {
      Logger.debug(`读取调度器快照失败: ${String(error)}`, 'scheduler');
    }
  }

  private enqueueCommand(
    label: string,
    command: () => Promise<{ success: boolean; error?: string | null; message?: string | null }>,
  ): void {
    this.commandChain = this.commandChain
      .then(async () => {
        const response = await command();
        if (!response.success) {
          const notice = noticeFromResponse(response);
          if (notice && this.callbacks.onErrorNotice) {
            this.callbacks.onErrorNotice({ ...notice, message: `${label}失败：${notice.message}` }, 'warn');
          } else {
            this.emitLog('warn', `${label}失败: ${describeFailure(response)}`);
          }
        }
      })
      .catch(error => {
        this.emitLog('warn', `${label}失败: ${error instanceof Error ? error.message : String(error)}`);
      });
  }

  private emitLog(level: 'info' | 'warn' | 'error' | 'debug', message: string): void {
    this.callbacks.onLog?.({
      type: 'log',
      timestamp: new Date().toISOString(),
      level: level.toUpperCase() as 'INFO' | 'WARN' | 'ERROR' | 'DEBUG',
      channel: 'scheduler',
      message,
    } as Parameters<NonNullable<SchedulerCallbacks['onLog']>>[0]);
  }

  private handleConnectionChange(connected: boolean): void {
    this.connected = connected;
    this.callbacks.onConnectionChange?.(connected);
    if (!connected) this.setStatus('not_connected');
  }

  private setStatus(status: SchedulerStatus): void {
    if (this._status === status) return;
    this._status = status;
    this.callbacks.onStatusChange?.(status);
  }

  private rememberNames(tasks: readonly SchedulerTask[]): void {
    for (const task of tasks) this.logicalNames.set(task.logicalId, task.name);
    // 名称表只用于失败提示，限制大小避免长时间运行无限增长。
    while (this.logicalNames.size > 500) {
      const oldest = this.logicalNames.keys().next().value;
      if (oldest === undefined) break;
      this.logicalNames.delete(oldest);
    }
  }

  private applySnapshot(snapshot: SchedulerSnapshot): void {
    this.systemActive = snapshot.system_active;
    this._paused = snapshot.paused;
    this.currentTask = snapshot.current_task ? toSchedulerTask(snapshot.current_task) : null;
    this.queue = (snapshot.queue ?? []).map(toSchedulerTask);
    this.waiting = (snapshot.waiting ?? []).map(toWaitingTask);
    this.completelyIdle = snapshot.completely_idle;
    this.quotas = snapshot.quotas;
    this.rememberNames([
      ...(this.currentTask ? [this.currentTask] : []),
      ...this.queue,
      ...this.waiting.map(item => item.task),
    ]);
    this.setStatus(this.connected || this.systemActive ? snapshot.status : 'not_connected');
    if (snapshot.progress && this.currentTask) {
      this.callbacks.onProgressUpdate?.(this.currentTask.id, {
        current: snapshot.progress.current ?? 0,
        total: snapshot.progress.total ?? 0,
        node: snapshot.progress.node ?? null,
      });
    }
    if (snapshot.expedition_remaining_seconds != null) {
      this.callbacks.onExpeditionTimerTick?.(snapshot.expedition_remaining_seconds);
    }
    this.callbacks.onQuotaChange?.();
    this.notifyQueueChange();
  }

  private handleEvent(event: SchedulerEvent): void {
    switch (event.type) {
      case 'snapshot':
        this.applySnapshot(event.snapshot);
        return;
      case 'status_change':
        this._paused = event.paused ?? false;
        this.setStatus(event.status);
        return;
      case 'progress_update':
        this.callbacks.onProgressUpdate?.(event.task_id, {
          current: event.progress.current ?? 0,
          total: event.progress.total ?? 0,
          node: event.progress.node ?? null,
        });
        return;
      case 'task_completed':
        this.callbacks.onTaskCompleted?.(
          event.task_id,
          event.success,
          (event.result ?? null) as Parameters<NonNullable<SchedulerCallbacks['onTaskCompleted']>>[2],
          event.error ?? null,
        );
        return;
      case 'logical_task_completed':
        if (!event.success && event.error && event.error_code && this.callbacks.onErrorNotice) {
          const name = this.logicalNames.get(event.logical_id);
          this.callbacks.onErrorNotice({
            code: event.error_code,
            message: `${name ? `任务「${name}」` : '任务'}失败：${event.error}`,
            hint: event.error_hint ?? null,
            actions: actionsForCode(event.error_code),
          }, 'error');
        }
        this.callbacks.onLogicalTaskCompleted?.(
          event.logical_id,
          event.success,
          event.error ?? null,
          event.counted_round ?? false,
          event.reason,
        );
        return;
      case 'logical_task_canceled':
        this.callbacks.onLogicalTaskCanceled?.(event.logical_id, event.reason);
        return;
      case 'queue_change':
        this.currentTask = event.current_task ? toSchedulerTask(event.current_task) : null;
        this.queue = (event.queue ?? []).map(toSchedulerTask);
        this.waiting = (event.waiting ?? []).map(toWaitingTask);
        this.rememberNames([
          ...(this.currentTask ? [this.currentTask] : []),
          ...this.queue,
          ...this.waiting.map(item => item.task),
        ]);
        this.completelyIdle = this.currentTask === null
          && this.queue.length === 0
          && this.waiting.length === 0
          && this._status === 'idle'
          && this.systemActive;
        this.notifyQueueChange();
        return;
      case 'expedition_timer_tick':
        this.callbacks.onExpeditionTimerTick?.(event.remaining_seconds);
        return;
      case 'quota_change':
        this.quotas = event.quotas;
        this.callbacks.onQuotaChange?.();
        return;
      case 'log':
        // 后端其他日志已经通过进程 stdout 进入日志面板，这里只转发调度器自身的日志。
        if (event.channel === 'scheduler') {
          this.callbacks.onLog?.({
            type: 'log',
            timestamp: event.timestamp,
            level: event.level,
            channel: event.channel,
            message: event.message,
          } as Parameters<NonNullable<SchedulerCallbacks['onLog']>>[0]);
        }
        return;
      default:
        return;
    }
  }
}
