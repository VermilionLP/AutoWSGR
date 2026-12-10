# 任务调度系统

> 主要目录：`src/model/scheduler/`、`src/controller/app/SchedulerBinder.ts`、
> `src/controller/app/AutomationSync.ts`、`src/controller/app/ScheduledTaskLoader.ts`

**后端是唯一的调度所有者。** 优先级、单轮拆分、重试、轮次间隔、终点计数、停止条件、
远征、Cron 与每日额度全部由后端 `autowsgr/scheduler/service/` 执行，规则、接口和事件见
仓库根目录 [`docs/architecture/backend-scheduler.md`](../../../docs/architecture/backend-scheduler.md)。
GUI 不再保存任务状态机、队列或额度；GUI 与后端生死绑定，关闭 GUI 即丢弃队列。

## GUI 侧组件

| 组件 | 责任 |
|---|---|
| `Scheduler` (`model/scheduler/Scheduler.ts`) | 后端调度器客户端：把用户意图转成 `/api/scheduler/*` 请求，订阅 `/ws/events` 维护只读视图，把事件转换为 `SchedulerCallbacks` |
| `AutomationSync` | 把日常自动化设置与预构建任务推送到 `PUT /api/scheduler/automation`；系统启动后每 60 秒重新构建，设置保存后立即同步 |
| `ScheduledTaskLoader` | 读取计划并构建常规出击、刷胖次、决战（含旧决战计划）的预构建请求；不入队、不判断额度 |
| `SchedulerBinder` | 把调度事件绑定到界面：状态、进度、队列、日志、远征倒计时、额度刷新 |
| `SchedulerRuntimeTracker` | 从后端 stdout 日志派生演习进度、掉落统计等显示状态 |

`Scheduler` 的公开方法（`addTask`、`startConsuming`、`removeTask`、`moveTask`、`clearQueue`、
`stopRunning`、`status`、`currentRunningTask`、`taskQueue`、`waitingTaskList`）与切换前保持一致，
作战页、计划预览、任务组和模板的入队入口不需要感知后端调度。

## 约束

- 入队、开始、删除、移动、清空按调用顺序串行发送，保证批量入队的顺序。
- 本地视图只来自后端快照和事件；断线重连后后端先推送 `snapshot`，本地视图整体替换。
- `/ws/events` 的 `log` 事件只转发 `channel === 'scheduler'` 的调度器日志，其余后端日志
  已经通过进程 stdout 进入日志面板，避免重复。
- 自动出征剩余次数由后端额度 (`quotas.normal_fight_completed`) 与
  `shared/normalFightQuota.ts` 的额度键计算，键与后端 `normal_fight_task_key` 完全一致。
- 自动强化保持为手动的一次性操作，不进入调度队列。

## 类型

调度器 DTO 取自 `src/types/schedulerApi.ts`，它从 `contracts/openapi.json` 生成的
`src/types/api.generated.ts` 中选取类型。后端接口变化后运行 `npm run gen:api-types`；
CI 用 `npm run check:api-types` 检查生成文件是否最新。

## 测试

- GUI：`npm run test:scheduler-domain`（客户端映射、入队顺序、事件转换、断线恢复、
  自动化任务构建与同步、决战请求与舰名转换）。
- 后端调度规则：仓库根目录 `testing/scheduler_service/`（pytest）。
