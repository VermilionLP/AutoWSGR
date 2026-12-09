/**
 * scheduler/ 模块入口 —— 后端调度器客户端与共享类型。
 * 调度规则由后端 autowsgr/scheduler/service 执行，见 docs/architecture/backend-scheduler.md。
 */
export { Scheduler, toSchedulerTask } from './Scheduler';
export {
  DEFAULT_NORMAL_FIGHT_DAILY_EXECUTIONS,
  MAX_NORMAL_FIGHT_DAILY_EXECUTIONS,
  normalFightDailyLimit,
  normalFightTaskKey,
  uniqueNormalFightTasks,
} from '../../shared/normalFightQuota.js';

// 类型 re-export（来自 types/scheduler.ts）
export {
  TaskPriority,
  type SchedulerTaskType,
  type SchedulerTask,
  type SchedulerStatus,
  type SchedulerCallbacks,
  type LogicalTaskCancelReason,
  type LogicalTaskCompletionReason,
  type SchedulerWaitingTask,
} from '../../types/scheduler';
