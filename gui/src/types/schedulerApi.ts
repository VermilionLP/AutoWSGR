/**
 * 后端调度器 (/api/scheduler, /ws/events) 的契约类型。
 *
 * 全部取自由 contracts/openapi.json 生成的 api.generated.ts，GUI 不手写这些 DTO；
 * 后端接口变化后运行 `npm run gen:api-types`。
 */
import type { components } from './api.generated.js';

type Schemas = components['schemas'];

export type SchedulerSnapshot = Schemas['SchedulerSnapshot'];
export type SchedulerTaskView = Schemas['SchedulerTaskView'];
export type WaitingTaskView = Schemas['WaitingTaskView'];
export type QuotaSnapshot = Schemas['QuotaSnapshot'];
export type SchedulerAddTaskRequest = Schemas['SchedulerAddTaskRequest'];
export type SchedulerAddTaskResponse = Schemas['SchedulerAddTaskResponse'];
export type SchedulerClearResponse = Schemas['SchedulerClearResponse'];
export type AutomationConfig = Schemas['AutomationConfig'];
export type AutomationConfigRequest = Schemas['AutomationConfigRequest'];
export type PrebuiltFightTask = Schemas['PrebuiltFightTaskRequest'];
export type PrebuiltDecisiveTask = Schemas['PrebuiltDecisiveTaskRequest'];
export type NormalFightAutomationTask = Schemas['NormalFightAutomationTaskRequest'];

export type SchedulerEvent =
  | Schemas['SnapshotEvent']
  | Schemas['StatusChangeEvent']
  | Schemas['ProgressUpdateEvent']
  | Schemas['TaskCompletedEvent']
  | Schemas['LogicalTaskCompletedEvent']
  | Schemas['LogicalTaskCanceledEvent']
  | Schemas['QueueChangeEvent']
  | Schemas['ExpeditionTimerTickEvent']
  | Schemas['QuotaChangeEvent']
  | Schemas['LogEvent'];
